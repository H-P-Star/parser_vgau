"""Extract dated timetable rows without opening any meeting links."""

import contextlib
from datetime import datetime, timedelta
import json
from pathlib import Path
import re
import struct
import sys
from urllib.parse import urlsplit
from xml.etree import ElementTree as ET
import zipfile

from legacy_doc import document_text


DATE = re.compile(r"(?<!\d)(\d{1,2})[./](\d{1,2})[./](\d{4}|\d{2})(?!\d)")
WEEKDAY = re.compile(r"понедельник|вторник|среда|четверг|пятница|суббота|воскресенье", re.I)
HOUR = r"([01]?\d|2[0-3])[.:]([0-5]\d)"
TIME = re.compile(rf"^{HOUR}(?:\s*[-–—−]\s*{HOUR})?$")
LINK = re.compile(r"https?://[^\s<>\x00-\x1f]+", re.I)
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
MAX_SIZE = 25 * 1024 * 1024


def clean(text):
    return " ".join((text or "").replace("\u00ad", "").split())


def date_in(text):
    match = DATE.search(text)
    if not match:
        return None
    day, month, year = map(int, match.groups())
    try:
        return datetime(year + 2000 if year < 100 else year, month, day)
    except ValueError:
        return None


def kind_of(title):
    if re.match(r"лек(?:ц|ция)", title, re.I):
        return "lecture"
    if re.match(r"(практ|лаборат|семинар)", title, re.I):
        return "practice"
    return "other"


def valid_link(url):
    try:
        parts = urlsplit(url)
        return parts.scheme in ("http", "https") and bool(parts.hostname and "." in parts.hostname) and not parts.username
    except ValueError:
        return False


def visible_links(text):
    text = re.split(r"(?i)\b(?:код|пароль|идентификатор)\s*[:\n ]", text or "", 1)[0]
    for part in re.split(r"(?=https?://)", text, flags=re.I):
        candidate = re.sub(r"\s*\r?\n\s*(?=[A-Za-z0-9/?.&%_=+~#-])", "", part)
        for link in LINK.findall(candidate):
            yield link.rstrip(".,;)]")


def choose_link(hyperlinks, text):
    for url in [*hyperlinks, *visible_links(text)]:
        if valid_link(url):
            return url
    return ""


def append_slot(slots, day, time, title, room, teacher, hyperlinks=()):
    match = TIME.fullmatch(clean(time))
    title = re.sub(r"^(Лекц|Практ)\s*\.?\s*\.+\s*", r"\1. ", clean(title), flags=re.I)
    if not day or not match or not title:
        return
    hour, minute, end_hour, end_minute = match.groups()
    start = day.replace(hour=int(hour), minute=int(minute))
    end = start + timedelta(minutes=95)
    if end_hour:
        end = day.replace(hour=int(end_hour), minute=int(end_minute))
        if end <= start:
            end += timedelta(days=1)
    url = choose_link(hyperlinks, room)
    if not url:
        url = choose_link((), title)
    slots.append({
        "title": title,
        "teacher": clean(teacher),
        "room": "" if url else clean(room),
        "url": url,
        "kind": kind_of(title),
        "start": start.isoformat(timespec="minutes"),
        "end": end.isoformat(timespec="minutes"),
        "estimatedEnd": not bool(end_hour),
    })


def legacy_rows(path):
    cells = document_text(path.read_bytes()).split("\x07")
    day = None
    slots = []
    for index, value in enumerate(cells):
        cell = clean(value)
        if (WEEKDAY.search(cell) or DATE.fullmatch(cell)) and date_in(cell):
            day = date_in(cell)
        if TIME.fullmatch(cell) and index + 3 < len(cells):
            title, room, teacher = cells[index + 1:index + 4]
            append_slot(slots, day, cell, title, room.replace("\x0b", "\n"), teacher)
    return slots


def docx_rows(path):
    slots = []
    day = None
    with zipfile.ZipFile(path) as archive:
        if archive.getinfo("word/document.xml").file_size > MAX_SIZE:
            raise ValueError("Таблица DOCX слишком большая.")
        document = ET.fromstring(archive.read("word/document.xml"))
        relations = {}
        rels_file = "word/_rels/document.xml.rels"
        if rels_file in archive.namelist():
            if archive.getinfo(rels_file).file_size > MAX_SIZE:
                raise ValueError("Таблица ссылок DOCX слишком большая.")
            for element in ET.fromstring(archive.read(rels_file)):
                if element.get("Type", "").endswith("/hyperlink"):
                    relations[element.get("Id")] = element.get("Target", "")
        for row in document.iter(W + "tr"):
            cells = row.findall(W + "tc")
            values = [
                "\n".join("".join(t.text or "" for t in p.iter(W + "t")) for p in cell.findall(W + "p"))
                for cell in cells
            ]
            for index, value in enumerate(values):
                if index == 0 and date_in(value):
                    day = date_in(value)
                if TIME.fullmatch(clean(value)) and index + 2 < len(values):
                    title, room = values[index + 1:index + 3]
                    teacher = values[index + 3] if index + 3 < len(values) else ""
                    links = [
                        relations.get(link.get(R + "id"), "")
                        for cell in cells[index + 1:index + 3]
                        for link in cell.iter(W + "hyperlink")
                    ]
                    append_slot(slots, day, value, title, room, teacher, links)
    return slots


def pdf_rows(path):
    import pymupdf

    slots = []
    day = None
    with pymupdf.open(path) as document:
        if document.needs_pass:
            raise ValueError("Документ PDF защищён паролем.")
        if len(document) > 75:
            raise ValueError("Ожидается расписание PDF до 75 страниц.")
        for page in document:
            links = [link for link in page.get_links() if link.get("uri")]
            for table in page.find_tables().tables:
                if table.col_count < 4:
                    continue
                values = table.extract()
                time_columns = [
                    sum(bool(TIME.fullmatch(clean(row[col]))) for row in values)
                    for col in range(table.col_count - 2)
                ]
                time_col = max(range(len(time_columns)), key=time_columns.__getitem__)
                if time_columns[time_col] == 0:
                    continue
                time = ""
                merged_title = ""
                for index, cells in enumerate(values):
                    dates = [date_in(value or "") for value in cells[:time_col]]
                    new_day = next((date for date in dates if date), None)
                    if new_day:
                        day = new_day
                        time = ""
                        merged_title = ""
                    table_row = table.rows[index]
                    current_time = clean(cells[time_col])
                    title, room = cells[time_col + 1:time_col + 3]
                    teacher = cells[time_col + 3] if len(cells) > time_col + 3 else ""
                    if TIME.fullmatch(current_time):
                        time = current_time
                        merged_title = title
                    elif not clean(teacher) or not (clean(title) or clean(merged_title)):
                        continue
                    boxes = table_row.cells[time_col + 1:time_col + 3]
                    annotations = []
                    for cell in reversed(boxes):  # Prefer the classroom/link column.
                        if not cell:
                            continue
                        box = pymupdf.Rect(cell)
                        for link in links:
                            rect = link["from"]
                            center = (rect.tl + rect.br) / 2
                            if center in box:
                                annotations.append(link["uri"])
                    if not TIME.fullmatch(current_time):
                        if not choose_link(annotations, room):
                            continue
                        title = title or merged_title
                    append_slot(slots, day, time, title, room, teacher, annotations)
    return slots


def read_schedule(path):
    path = Path(path)
    if path.stat().st_size > MAX_SIZE:
        raise ValueError("Размер расписания превышает 25 МБ.")
    parsers = {".pdf": pdf_rows, ".docx": docx_rows, ".doc": legacy_rows}
    parser = parsers.get(path.suffix.lower())
    if not parser:
        raise ValueError("Откройте расписание в формате PDF, DOC или DOCX.")
    with contextlib.redirect_stdout(sys.stderr):
        slots = parser(path)

    unique = {}
    for slot in slots:
        key = (slot["start"], slot["title"].casefold(), slot["teacher"].casefold())
        if key not in unique or (slot["url"] and not unique[key]["url"]):
            unique[key] = slot
    if not unique:
        raise ValueError("В документе не найдены строки с датой, временем и дисциплиной.")
    return sorted(unique.values(), key=lambda slot: slot["start"])


if __name__ == "__main__":
    try:
        print(json.dumps({"slots": read_schedule(sys.argv[1])}, ensure_ascii=True))
    except (OSError, ValueError, KeyError, IndexError, ET.ParseError, struct.error, zipfile.BadZipFile) as error:
        print(json.dumps({"error": str(error) or "Не удалось прочитать файл."}, ensure_ascii=True))
        sys.exit(1)
