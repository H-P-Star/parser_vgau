"""Read text pieces from Word 97–2003 files (MS-CFB and MS-DOC)."""

import re
import struct


END = 0xFFFFFFFE
FREE = 0xFFFFFFFF


def u16(data, offset):
    return struct.unpack_from("<H", data, offset)[0]


def u32(data, offset):
    return struct.unpack_from("<I", data, offset)[0]


def integers(data):
    return struct.unpack(f"<{len(data) // 4}I", data)


class CompoundDocument:
    def __init__(self, data):
        if data[:8] != bytes.fromhex("D0CF11E0A1B11AE1"):
            raise ValueError("Файл не является документом Word 97–2003.")
        shift = u16(data, 30)
        if shift not in (9, 12) or u16(data, 32) != 6:
            raise ValueError("Неподдерживаемый формат контейнера DOC.")
        self.data = data
        self.sector_size = 1 << shift
        fat_sectors = list(integers(data[76:512]))
        next_difat = u32(data, 68)
        difat_count = u32(data, 72)
        if difat_count > len(data) // self.sector_size:
            raise ValueError("Повреждённая таблица секторов DOC.")
        for _ in range(difat_count):
            *sectors, next_difat = integers(self.sector(next_difat))
            fat_sectors.extend(sectors)
        count = u32(data, 44)
        self.fat = integers(b"".join(self.sector(i) for i in fat_sectors[:count]))
        directory = self.chain(u32(data, 48), self.fat, self.sector)
        self.entries = {}
        for offset in range(0, len(directory), 128):
            entry = directory[offset:offset + 128]
            name_length = u16(entry, 64)
            if entry[66] not in (2, 5) or not 2 <= name_length <= 64:
                continue
            name = entry[:name_length - 2].decode("utf-16-le")
            size = u32(entry, 120) if shift == 9 else struct.unpack_from("<Q", entry, 120)[0]
            self.entries[name] = (u32(entry, 116), size)
        mini_start, mini_size = self.entries["Root Entry"]
        self.mini_stream = self.chain(mini_start, self.fat, self.sector)[:mini_size]
        self.mini_fat = integers(self.chain(u32(data, 60), self.fat, self.sector))
        self.mini_cutoff = u32(data, 56)

    def sector(self, index):
        start = (index + 1) * self.sector_size
        end = start + self.sector_size
        if end > len(self.data):
            raise ValueError("Недопустимый номер сектора DOC.")
        return self.data[start:end]

    @staticmethod
    def chain(index, allocation, read_sector):
        parts = []
        visited = set()
        while index not in (END, FREE):
            if index >= len(allocation) or index in visited:
                raise ValueError("Повреждённая цепочка секторов DOC.")
            visited.add(index)
            parts.append(read_sector(index))
            index = allocation[index]
        return b"".join(parts)

    def mini_sector(self, index):
        start = 64 * index
        if start + 64 > len(self.mini_stream):
            raise ValueError("Недопустимый номер мини-сектора DOC.")
        return self.mini_stream[start:start + 64]

    def stream(self, name):
        index, size = self.entries[name]
        if size < self.mini_cutoff:
            data = self.chain(index, self.mini_fat, self.mini_sector)
        else:
            data = self.chain(index, self.fat, self.sector)
        if len(data) < size:
            raise ValueError("Поток DOC неожиданно закончился.")
        return data[:size]


def document_text(data):
    container = CompoundDocument(data)
    word = container.stream("WordDocument")
    if u16(word, 0) != 0xA5EC or u16(word, 2) < 0xC1:
        raise ValueError("Поддерживаются документы Word 97–2003 и DOCX.")
    flags = u16(word, 10)
    if flags & 0x8100:
        raise ValueError("Документ DOC защищён паролем.")
    table = container.stream("1Table" if flags & 0x0200 else "0Table")
    main_chars = u32(word, 0x4C)
    offset, length = struct.unpack_from("<II", word, 0x1A2)
    clx = table[offset:offset + length]
    cursor = 0
    while cursor < len(clx) and clx[cursor] == 1:
        cursor += 3 + u16(clx, cursor + 1)
    if cursor >= len(clx) or clx[cursor] != 2:
        raise ValueError("Таблица текстовых фрагментов DOC не найдена.")
    length = u32(clx, cursor + 1)
    pieces = clx[cursor + 5:cursor + 5 + length]
    if len(pieces) != length or length < 4 or (length - 4) % 12:
        raise ValueError("Недопустимая таблица текстовых фрагментов DOC.")

    count = (length - 4) // 12
    parts = []
    for i in range(count):
        start, end = struct.unpack_from("<II", pieces, i * 4)
        if start >= main_chars:
            break
        offset = u32(pieces, (count + 1) * 4 + i * 8 + 2)
        size = min(end, main_chars) - start
        if size < 0:
            raise ValueError("Повреждённый текстовый фрагмент DOC.")
        if offset & 0x40000000:
            offset = (offset & 0x3FFFFFFF) // 2
            # Word stores compressed pieces as single-byte characters.
            parts.append(word[offset:offset + size].decode("cp1252", errors="replace"))
        else:
            parts.append(word[offset:offset + size * 2].decode("utf-16-le", errors="replace"))

    text = "".join(parts)

    def field(match):
        url = re.search(r'HYPERLINK\s+"(https?://[^"]+)"', match[1], re.I)
        return url[1] if url else (match[2] or "")

    return re.sub(r"\x13([^\x14\x15]*)(?:\x14([^\x15]*))?\x15", field, text)
