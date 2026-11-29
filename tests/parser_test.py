import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile
from urllib.parse import urlsplit

import pymupdf


ROOT = Path(__file__).resolve().parents[1]
DEFAULT = [sys.executable, str(ROOT / "parser" / "schedule.py")]
PARSER = [sys.argv.pop(1)] if len(sys.argv) == 2 and sys.argv[1].lower().endswith(".exe") else DEFAULT


def parse(path):
    process = subprocess.run([*PARSER, str(path)], capture_output=True, text=True, timeout=90)
    result = json.loads(process.stdout)
    if process.returncode:
        raise RuntimeError(result.get("error", process.stderr))
    return result["slots"]


class ScheduleParserTest(unittest.TestCase):
    def test_pdf_keeps_merged_date_and_annotation_url(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "schedule.pdf"
            with pymupdf.open() as pdf:
                page = pdf.new_page()
                columns = (20, 110, 210, 345, 495, 580)
                rows = (35, 65, 100, 135)
                for y in rows:
                    page.draw_line((20 if y != 100 else 110, y), (580, y))
                for x in columns:
                    page.draw_line((x, 35), (x, 135))
                for x, word in zip(columns, ("Date", "Time", "Subject", "Location", "Teacher")):
                    page.insert_text((x + 4, 55), word)
                url = "https://salutejazz.ru/room?psw=test-token"
                page.insert_text((24, 97), "07.12.26")
                page.insert_text((114, 82), "9.50-11.25")
                page.insert_text((214, 82), "Data analysis")
                page.insert_text((349, 82), "Join meeting")
                page.insert_text((499, 82), "Professor")
                page.insert_link({"kind": pymupdf.LINK_URI, "from": pymupdf.Rect(348, 72, 430, 86), "uri": url})
                page.insert_text((114, 117), "19.15")
                page.insert_text((214, 117), "Databases")
                page.insert_text((349, 113), "https://telemost.yandex")
                page.insert_text((349, 125), ".ru/j/1234567")
                pdf.save(path)
            first, second = parse(path)
            self.assertEqual(first["start"], "2026-12-07T09:50")
            self.assertEqual(first["end"], "2026-12-07T11:25")
            self.assertEqual(first["url"], url)
            self.assertEqual(second["url"], "https://telemost.yandex.ru/j/1234567")
            self.assertEqual(second["end"], "2026-12-07T20:50")
            self.assertTrue(second["estimatedEnd"])

    def test_docx_reads_hyperlink_and_continuation_row(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "schedule.docx"
            w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            r = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

            def row(*cells):
                return "<w:tr>" + "".join(f"<w:tc><w:p>{value}</w:p></w:tc>" for value in cells) + "</w:tr>"

            def txt(value):
                return f"<w:r><w:t>{value}</w:t></w:r>"

            records = row(txt("Понедельник 07.12.26"), txt("9.50-11.25"), txt("Лекц. Тест"),
                          '<w:hyperlink r:id="rId1">' + txt("Войти") + '</w:hyperlink>', txt("Преподаватель"))
            records += row("", txt("14.00-15.35"), txt("Практ. Тест"), "", txt("Преподаватель"))
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("word/document.xml", f'<w:document xmlns:w="{w}" xmlns:r="{r}"><w:body><w:tbl>{records}</w:tbl></w:body></w:document>')
                archive.writestr("word/_rels/document.xml.rels",
                                 f'<Relationships><Relationship Id="rId1" Type="{r}/hyperlink" Target="https://vk.com/call/join/test"/></Relationships>')
            first, second = parse(path)
            self.assertEqual(first["kind"], "lecture")
            self.assertEqual(first["url"], "https://vk.com/call/join/test")
            self.assertEqual(second["start"], "2026-12-07T14:00")
            self.assertFalse(second["url"])

    def test_supplied_schedule_formats_when_available(self):
        docs = list(ROOT.glob("PI-*.doc"))
        pdfs = list(ROOT.glob("3_sokr_*.pdf"))
        if not docs or not pdfs:
            self.skipTest("Original schedules are local.")
        december = parse(docs[0])
        april = parse(pdfs[0])
        self.assertEqual(len(december), 53)
        self.assertEqual(december[1]["start"], "2026-12-07T17:40")
        self.assertTrue(all(not slot["url"] for slot in december))
        self.assertEqual(len(april), 58)
        self.assertEqual(sum(bool(slot["url"]) for slot in april), 48)
        self.assertEqual(sum(slot["start"] == "2026-04-16T19:15" for slot in april), 2)
        self.assertEqual({urlsplit(slot["url"]).hostname for slot in april if slot["url"]},
                         {"telemost.yandex.ru", "salutejazz.ru", "jazz.sber.ru", "vk.com"})
        self.assertTrue(all("psw=" in slot["url"] for slot in april if "jazz.ru" in slot["url"]))


if __name__ == "__main__":
    unittest.main()
