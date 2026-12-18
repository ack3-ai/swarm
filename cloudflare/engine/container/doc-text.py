#!/usr/bin/python3 -I
"""Text copies of documents for audit agents (installed as /usr/local/bin/ack3-read).

ack3-read FILE
    Print FILE as text: PDF, DOCX, PPTX, XLSX, ODT, ODP, ODS or HTML.
ack3-read --index SOURCE OUTPUT [--budget SECONDS] [--exclude-from FILE|-]
    Workspace preparation: write a copy of every document under SOURCE to
    OUTPUT/<relative path>.md and list each document in OUTPUT/INDEX.md. HTML is
    not copied. Directories named in the exclude file (one relative path per line)
    are skipped, as are .git and node_modules. Without documents, nothing is created.

Standard library only (Python 3.10); PDFs go through pdftotext from poppler-utils.
The files are untrusted: sizes, counts and time are capped, and a document that
cannot be read becomes one line, never a failure of the preparation.
"""
import html.parser
import os
import posixpath
import re
import shutil
import signal
import stat
import struct
import subprocess
import sys
import threading
import time
import xml.etree.ElementTree as ET
import zipfile

MAX_FILE_BYTES = 50 * 1024 * 1024
MAX_DOCUMENTS = 200
BUDGET_SECONDS = 60
PDF_SECONDS = 20  # one PDF in the preparation pass
MAX_TEXT_BYTES = 8 * 1024 * 1024  # one text copy
MAX_ALL_TEXT_BYTES = 100 * 1024 * 1024  # all copies of one pass
MAX_ZIP_MEMBERS = 10000
MAX_PART_BYTES = 16 * 1024 * 1024  # one unpacked XML part
MAX_UNPACKED_BYTES = 64 * 1024 * 1024  # all parts read from one document
MAX_COLUMNS = 200
MAX_REPEAT = 100  # copies of a repeated spreadsheet row or cell
MAX_INDEX_ENTRIES = 2000
SCANNED_CHARACTERS_PER_PAGE = 16

CONVERTED = ('.pdf', '.docx', '.pptx', '.xlsx', '.odt', '.odp', '.ods')
OLD_FORMATS = {'.doc': ('Word', 'DOCX'), '.xls': ('Excel', 'XLSX'), '.ppt': ('PowerPoint', 'PPTX')}
HTML = ('.html', '.htm')
SKIPPED_DIRECTORIES = ('.git', 'node_modules')
SCANNED_NOTE = ('Scanned PDF with no text layer. Convert it with OCR before the audit if it matters; '
                'Claude agents can open the PDF directly.')


class Skip(Exception):
    """A document that is not converted; the message is the reason."""


class Note(Exception):
    """A document whose copy is one explanatory line instead of its text."""

    def __init__(self, line, reason):
        super().__init__(line)
        self.reason = reason


def extension(path):
    return os.path.splitext(path)[1].lower()


def one_line(text, limit=200):
    return re.sub(r'[\x00-\x1f\x7f]', '?', str(text))[:limit]


def local(name):
    return name.rsplit('}', 1)[-1]


def attribute(element, name):
    for key, value in element.attrib.items():
        if local(key) == name:
            return value
    return None


def relationship_id(element):
    for key, value in element.attrib.items():
        if key.startswith('{') and local(key) == 'id':
            return value
    return None


def children(element, name):
    return [child for child in element if local(child.tag) == name]


def first(element, name):
    for node in element.iter():
        if local(node.tag) == name:
            return node
    return None


def markdown_table(rows):
    rows = [row for row in rows if any(cell.strip() for cell in row)]
    if not rows:
        return ''
    width = max(len(row) for row in rows)
    lines = []
    for number, row in enumerate(rows):
        cells = [' '.join(cell.split()).replace('|', '\\|') for cell in row] + [''] * (width - len(row))
        lines.append('| ' + ' | '.join(cells) + ' |')
        if number == 0:
            lines.append('|' + ' --- |' * width)
    return '\n'.join(lines)


def join_blocks(blocks):
    return '\n\n'.join(block for block in blocks if block)


# ZIP-based documents (OOXML and OpenDocument)

def zip_entry_count(handle):
    """Entry count from the end-of-archive record, read before zipfile builds its list."""
    handle.seek(0, os.SEEK_END)
    size = handle.tell()
    tail = min(size, 65536 + 22)
    handle.seek(size - tail)
    data = handle.read(tail)
    at = data.rfind(b'PK\x05\x06')
    if at < 0 or len(data) - at < 22:
        raise Skip('not a valid ZIP-based document')
    return struct.unpack('<H', data[at + 10:at + 12])[0]


class Package:
    def __init__(self, path, deadline):
        self.deadline = deadline
        self.unpacked = 0
        self.handle = open(path, 'rb')
        try:
            if zip_entry_count(self.handle) > MAX_ZIP_MEMBERS:
                raise Skip('more than %d parts inside the document' % MAX_ZIP_MEMBERS)
            self.handle.seek(0)
            self.archive = zipfile.ZipFile(self.handle)
        except zipfile.BadZipFile:
            self.handle.close()
            raise Skip('not a valid ZIP-based document')
        except BaseException:
            self.handle.close()
            raise
        self.parts = {}
        for info in self.archive.infolist():
            self.parts.setdefault(info.filename, info)
            self.parts.setdefault(info.filename.lower(), info)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.archive.close()
        self.handle.close()

    def read(self, name):
        info = self.parts.get(name) or self.parts.get(name.lower())
        if info is None:
            return None
        if time.monotonic() > self.deadline:
            raise Skip('the time budget was used up')
        limit = MAX_PART_BYTES // (1024 * 1024)
        if info.file_size > MAX_PART_BYTES:
            raise Skip('%s unpacks to more than %d MB' % (name, limit))
        with self.archive.open(info) as member:
            data = member.read(MAX_PART_BYTES + 1)
        if len(data) > MAX_PART_BYTES:
            raise Skip('%s unpacks to more than %d MB' % (name, limit))
        self.unpacked += len(data)
        if self.unpacked > MAX_UNPACKED_BYTES:
            raise Skip('the document unpacks to more than %d MB' % (MAX_UNPACKED_BYTES // (1024 * 1024)))
        return data

    def xml(self, name, required=False):
        data = self.read(name)
        if data is None:
            if required:
                raise Skip('%s is missing' % name)
            return None
        if data[:2] in (b'\xff\xfe', b'\xfe\xff') or b'\x00' in data[:4]:
            raise Skip('%s is not UTF-8 XML' % name)
        # Document XML never needs a DTD; refusing one rules out entity expansion.
        if b'<!DOCTYPE' in data or b'<!ENTITY' in data:
            raise Skip('%s declares a DTD or entities' % name)
        try:
            return ET.fromstring(data)
        except ET.ParseError as error:
            raise Skip('%s is not valid XML (%s)' % (name, one_line(error, 80)))

    def relationships(self, part):
        """Relationship id -> (type, part name) for an OOXML part."""
        name = posixpath.join(posixpath.dirname(part), '_rels', posixpath.basename(part) + '.rels')
        root = self.xml(name)
        result = {}
        if root is None:
            return result
        for node in root:
            target = node.get('Target') or ''
            if local(node.tag) != 'Relationship' or node.get('TargetMode') == 'External' or not target:
                continue
            path = target.lstrip('/') if target.startswith('/') else posixpath.normpath(
                posixpath.join(posixpath.dirname(part), target))
            result[node.get('Id')] = (node.get('Type') or '', path)
        return result


def word_text(element, parts):
    for node in element:
        name = local(node.tag)
        if name == 't':
            parts.append(node.text or '')
        elif name == 'tab':
            parts.append('\t')
        elif name in ('br', 'cr'):
            parts.append('\n')
        elif name == 'noBreakHyphen':
            parts.append('-')
        elif name not in ('pPr', 'rPr', 'del', 'moveFrom', 'delText', 'instrText', 'Fallback'):
            word_text(node, parts)


def word_paragraph(paragraph):
    parts = []
    word_text(paragraph, parts)
    text = ''.join(parts).strip()
    properties = next((node for node in paragraph if local(node.tag) == 'pPr'), None)
    if not text or properties is None:
        return text
    style = next((attribute(node, 'val') or '' for node in properties if local(node.tag) == 'pStyle'), '')
    outline = next((attribute(node, 'val') for node in properties if local(node.tag) == 'outlineLvl'), None)
    heading = re.search(r'heading\s*([1-9])', style, re.I)
    level = int(heading.group(1)) if heading else 1 if style.lower() == 'title' else (
        int(outline) + 1 if outline is not None and outline.isdigit() and int(outline) < 9 else 0)
    if level:
        return '#' * min(level, 6) + ' ' + text
    if any(local(node.tag) == 'numPr' for node in properties):
        return '- ' + text
    return text


def word_cell(cell):
    texts = []
    for node in cell.iter():
        if local(node.tag) == 'p':
            parts = []
            word_text(node, parts)
            texts.append(''.join(parts).strip())
    return ' '.join(text for text in texts if text)


def word_blocks(parent, blocks):
    for node in parent:
        name = local(node.tag)
        if name == 'p':
            blocks.append(word_paragraph(node))
        elif name == 'tbl':
            blocks.append(markdown_table([[word_cell(cell) for cell in children(row, 'tc')]
                                          for row in children(node, 'tr')]))
        elif name in ('sdt', 'sdtContent', 'customXml', 'ins', 'smartTag'):
            word_blocks(node, blocks)


def docx(package):
    body = first(package.xml('word/document.xml', required=True), 'body')
    if body is None:
        raise Skip('the document has no body')
    blocks = []
    word_blocks(body, blocks)
    return join_blocks(blocks)


def drawing_paragraph(paragraph):
    parts = []
    for node in paragraph.iter():
        name = local(node.tag)
        if name == 't':
            parts.append(node.text or '')
        elif name == 'br':
            parts.append('\n')
    return ''.join(parts).strip()


def drawing_blocks(parent, blocks):
    for node in parent:
        name = local(node.tag)
        if name == 'p':
            blocks.append(drawing_paragraph(node))
        elif name == 'tbl':
            blocks.append(markdown_table([
                [' '.join(drawing_paragraph(p) for p in cell.iter() if local(p.tag) == 'p') for cell in children(row, 'tc')]
                for row in children(node, 'tr')]))
        elif name != 'Fallback':
            drawing_blocks(node, blocks)


def pptx(package):
    relationships = package.relationships('ppt/presentation.xml')
    presentation = package.xml('ppt/presentation.xml')
    slides = []
    if presentation is not None:
        for node in presentation.iter():
            target = relationships.get(relationship_id(node)) if local(node.tag) == 'sldId' else None
            if target is not None:
                slides.append(target[1])
    if not slides:
        numbered = [name for name in package.parts if re.fullmatch(r'ppt/slides/slide\d+\.xml', name)]
        slides = sorted(numbered, key=lambda name: int(re.search(r'(\d+)\.xml$', name).group(1)))
    sections = []
    for number, part in enumerate(slides, 1):
        root = package.xml(part)
        if root is None:
            continue
        blocks = ['## Slide %d' % number]
        drawing_blocks(root, blocks)
        for kind, notes_part in package.relationships(part).values():
            notes = package.xml(notes_part) if kind.endswith('/notesSlide') else None
            if notes is not None:
                lines = []
                drawing_blocks(notes, lines)
                text = ' '.join(line for line in lines if line)
                if text:
                    blocks.append('Notes: ' + text)
        sections.append(join_blocks(blocks))
    return join_blocks(sections)


def sheet_string(node):
    parts = []
    for child in node:
        name = local(child.tag)
        if name == 't':
            parts.append(child.text or '')
        elif name != 'rPh':
            parts.append(sheet_string(child))
    return ''.join(parts)


def column_number(reference):
    match = re.match(r'([A-Za-z]{1,3})\d', reference or '')
    if not match:
        return None
    number = 0
    for letter in match.group(1).upper():
        number = number * 26 + ord(letter) - 64
    return number - 1


def sheet_value(cell, shared):
    kind = cell.get('t') or 'n'
    value = next((node.text or '' for node in cell if local(node.tag) == 'v'), '')
    if kind == 's':
        try:
            return shared[int(value)]
        except (ValueError, IndexError):
            return ''
    if kind == 'inlineStr':
        inline = next((node for node in cell if local(node.tag) == 'is'), None)
        return sheet_string(inline) if inline is not None else ''
    if kind == 'b':
        return 'TRUE' if value == '1' else 'FALSE'
    return value


def xlsx(package):
    strings = package.xml('xl/sharedStrings.xml')
    shared = [sheet_string(item) for item in strings if local(item.tag) == 'si'] if strings is not None else []
    relationships = package.relationships('xl/workbook.xml')
    sections = []
    for sheet in package.xml('xl/workbook.xml', required=True).iter():
        target = relationships.get(relationship_id(sheet)) if local(sheet.tag) == 'sheet' else None
        root = package.xml(target[1]) if target is not None else None
        if root is None:
            continue
        rows, cut = [], False
        for row in root.iter():
            if local(row.tag) != 'row':
                continue
            values, position = {}, 0
            for cell in children(row, 'c'):
                column = column_number(cell.get('r'))
                column = position if column is None else column
                position = column + 1
                if column >= MAX_COLUMNS:
                    cut = True
                    continue
                value = sheet_value(cell, shared)
                if value != '':
                    values[column] = value
            if values:
                rows.append([values.get(column, '') for column in range(max(values) + 1)])
        text = markdown_table(rows) or '(empty)'
        if cut:
            text += '\n\n(Columns after the %dth are left out.)' % MAX_COLUMNS
        sections.append('## Sheet: %s\n\n%s' % (one_line(sheet.get('name') or '?'), text))
    return join_blocks(sections)


def odf_inline(element):
    parts = [element.text or '']
    for node in element:
        name = local(node.tag)
        if name == 's':
            count = attribute(node, 'c') or '1'
            parts.append(' ' * min(int(count) if count.isdigit() else 1, 100))
        elif name == 'tab':
            parts.append('\t')
        elif name == 'line-break':
            parts.append('\n')
        elif name == 'note':
            body = ' '.join(odf_inline(p).strip() for p in node.iter() if local(p.tag) == 'p')
            parts.append(' [%s]' % body if body else '')
        elif name not in ('annotation', 'tracked-changes', 'note-citation'):
            parts.append(odf_inline(node))
        parts.append(node.tail or '')
    return ''.join(parts)


def repeated(element, name):
    value = attribute(element, name) or '1'
    return int(value) if value.isdigit() and int(value) > 0 else 1


def odf_rows(element, rows):
    for node in element:
        name = local(node.tag)
        if name == 'table-row':
            cells = []
            for cell in node:
                if local(cell.tag) not in ('table-cell', 'covered-table-cell'):
                    continue
                text = ' '.join(odf_inline(p).strip() for p in cell.iter() if local(p.tag) in ('p', 'h')).strip()
                count = min(repeated(cell, 'number-columns-repeated'), MAX_COLUMNS - len(cells))
                cells.extend([text] * (min(count, MAX_REPEAT) if text else count))
                if len(cells) >= MAX_COLUMNS:
                    break
            while cells and not cells[-1]:
                cells.pop()
            if cells:
                rows.extend([cells] * min(repeated(node, 'number-rows-repeated'), MAX_REPEAT))
        elif name in ('table-header-rows', 'table-rows', 'table-row-group'):
            odf_rows(node, rows)


def odf_table(table):
    rows = []
    odf_rows(table, rows)
    return markdown_table(rows)


def odf_blocks(nodes, blocks):
    for node in nodes:
        name = local(node.tag)
        if name == 'h':
            level = attribute(node, 'outline-level') or '1'
            text = odf_inline(node).strip()
            if text:
                blocks.append('#' * min(max(int(level) if level.isdigit() else 1, 1), 6) + ' ' + text)
        elif name == 'p':
            blocks.append(odf_inline(node).strip())
        elif name == 'list':
            for item in node:
                if local(item.tag) not in ('list-item', 'list-header'):
                    continue
                inner = []
                odf_blocks(item, inner)
                inner = [text for text in inner if text]
                blocks.extend(('- ' if number == 0 else '  ') + text.replace('\n', '\n  ') for number, text in enumerate(inner))
        elif name == 'table':
            blocks.append(odf_table(node))
        elif name not in ('tracked-changes', 'annotation', 'sequence-decls', 'variable-decls', 'user-field-decls', 'forms'):
            odf_blocks(node, blocks)


def opendocument(package, kind):
    body = first(package.xml('content.xml', required=True), 'body')
    if body is None:
        raise Skip('the document has no body')
    if kind == '.ods':
        spreadsheet = first(body, 'spreadsheet')
        tables = children(spreadsheet, 'table') if spreadsheet is not None else []
        return join_blocks('## Sheet: %s\n\n%s' % (one_line(attribute(table, 'name') or '?'), odf_table(table) or '(empty)')
                           for table in tables)
    if kind == '.odp':
        presentation = first(body, 'presentation')
        sections = []
        for number, page in enumerate(children(presentation, 'page') if presentation is not None else [], 1):
            blocks = ['## Slide %d' % number]
            odf_blocks([node for node in page if local(node.tag) != 'notes'], blocks)
            for notes in children(page, 'notes'):
                lines = []
                odf_blocks(notes, lines)
                text = ' '.join(line for line in lines if line)
                if text:
                    blocks.append('Notes: ' + text)
            sections.append(join_blocks(blocks))
        return join_blocks(sections)
    blocks = []
    odf_blocks(body, blocks)
    return join_blocks(blocks)


# PDF and HTML

def pdf(path, timeout):
    program = shutil.which('pdftotext')
    if program is None:
        raise Skip('pdftotext is not installed (poppler-utils)')
    # Reading order (no -layout): columns come out one after another and lines are
    # not padded with spaces, which reads best for a model.
    process = subprocess.Popen([program, '-enc', 'UTF-8', '-eol', 'unix', path, '-'], stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    expired = []

    def stop(timed_out):
        if timed_out:
            expired.append(True)
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass

    timer = threading.Timer(max(timeout, 0.1), stop, (True,))
    timer.start()
    try:
        data = process.stdout.read(MAX_TEXT_BYTES + 1)
        cut = len(data) > MAX_TEXT_BYTES
        if cut:
            stop(False)
        process.stdout.close()
        code = process.wait()
    finally:
        timer.cancel()
    if expired:
        raise Skip('pdftotext took longer than %.0f s' % timeout)
    if code != 0 and not cut:
        raise Skip({1: 'pdftotext could not open the PDF (damaged or password-protected)',
                    3: 'the PDF does not allow text extraction'}.get(code, 'pdftotext failed (exit %d)' % code))
    text = data.decode('utf-8', 'replace')
    pages = text.split('\f')
    if pages and not pages[-1].strip():
        pages.pop()
    if not cut and len(re.sub(r'\s+', '', text)) < SCANNED_CHARACTERS_PER_PAGE * max(len(pages), 1):
        raise Note(SCANNED_NOTE, 'scanned PDF with no text layer; needs OCR')
    blocks = ['## Page %d\n\n%s' % (number, page.strip() or '(no text)') for number, page in enumerate(pages, 1)]
    return join_blocks(blocks), '%d page%s' % (len(pages), '' if len(pages) == 1 else 's')


class HtmlText(html.parser.HTMLParser):
    HIDDEN = ('script', 'style', 'noscript', 'template', 'svg', 'object')
    BLOCKS = ('address', 'article', 'aside', 'blockquote', 'br', 'dd', 'details', 'div', 'dl', 'dt', 'figcaption',
              'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav',
              'ol', 'p', 'pre', 'section', 'summary', 'table', 'title', 'tr', 'ul')

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.blocks, self.current, self.hidden, self.preformatted = [], [], 0, 0

    def flush(self):
        text = ''.join(self.current)
        self.current = []
        text = text.strip('\n') if self.preformatted else ' '.join(text.split())
        if text and not re.fullmatch(r'[-#|\s]*', text):
            self.blocks.append(text + (' |' if text.startswith('| ') else ''))

    def handle_starttag(self, tag, attrs):
        if tag in self.HIDDEN:
            self.hidden += 1
        if self.hidden:
            return
        if tag in self.BLOCKS:
            self.flush()
        if tag == 'pre':
            self.blocks.append('```')
            self.preformatted += 1
        elif len(tag) == 2 and tag[0] == 'h' and tag[1] in '123456':
            self.current.append('#' * int(tag[1]) + ' ')
        elif tag == 'li':
            self.current.append('- ')
        elif tag in ('td', 'th'):
            self.current.append('| ')

    def handle_endtag(self, tag):
        if tag in self.HIDDEN:
            self.hidden = max(self.hidden - 1, 0)
            return
        if self.hidden:
            return
        if tag in self.BLOCKS:
            self.flush()
        if tag == 'pre' and self.preformatted:
            self.preformatted -= 1
            self.blocks.append('```')
        elif tag in ('td', 'th'):
            self.current.append(' ')

    def handle_data(self, data):
        if not self.hidden:
            self.current.append(data)


def html_text(path, deadline):
    parser = HtmlText()
    with open(path, 'rb') as handle:
        while True:
            chunk = handle.read(1024 * 1024)
            if not chunk:
                break
            if time.monotonic() > deadline:
                raise Skip('the time budget was used up')
            parser.feed(chunk.decode('utf-8', 'replace'))
    parser.close()
    parser.flush()
    return join_blocks(parser.blocks)


# One document

def convert(path, deadline, pdf_seconds, follow, allow_html):
    """(text, detail) for one document; raises Skip or Note."""
    try:
        status = os.stat(path) if follow else os.lstat(path)
    except FileNotFoundError:
        raise Skip('no such file: %s' % one_line(path))
    if stat.S_ISLNK(status.st_mode):
        raise Skip('symbolic link; not followed')
    if not stat.S_ISREG(status.st_mode):
        raise Skip('not a regular file')
    kind = extension(path)
    if kind in OLD_FORMATS:
        name, newer = OLD_FORMATS[kind]
        raise Note('The old %s format (%s) is not converted. Save it as %s or PDF before the audit.' % (name, kind, newer),
                   'old %s format; save it as %s or PDF' % (name, newer))
    if kind not in CONVERTED and not (allow_html and kind in HTML):
        raise Skip('%s files are not supported. ack3-read reads PDF, DOCX, PPTX, XLSX, ODT, ODP, ODS and HTML; '
                   'read text files directly' % (one_line(kind, 20) or 'Extensionless'))
    if status.st_size > MAX_FILE_BYTES:
        raise Skip('larger than the %d MB limit' % (MAX_FILE_BYTES // (1024 * 1024)))
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise Skip('the time budget was used up')
    detail = ''
    if kind == '.pdf':
        text, detail = pdf(os.path.abspath(path), min(pdf_seconds, remaining))
    elif kind in HTML:
        text = html_text(path, deadline)
    else:
        with Package(path, deadline) as package:
            text = {'.docx': docx, '.pptx': pptx, '.xlsx': xlsx}[kind](package) if kind in ('.docx', '.pptx', '.xlsx') \
                else opendocument(package, kind)
    encoded = text.encode('utf-8', 'replace')
    if len(encoded) > MAX_TEXT_BYTES:
        limit = MAX_TEXT_BYTES // (1024 * 1024)
        text = encoded[:MAX_TEXT_BYTES].decode('utf-8', 'ignore') + \
            '\n\n[Text copy cut at %d MB; the original has more.]' % limit
        detail = ', '.join(part for part in (detail, 'cut at %d MB' % limit) if part)
    return text, detail


def read_one(path):
    try:
        text, _ = convert(path, time.monotonic() + BUDGET_SECONDS, BUDGET_SECONDS, follow=True, allow_html=True)
    except (Skip, Note) as error:
        sys.stderr.write('ack3-read: %s\n' % error)
        return 1
    except Exception as error:  # Untrusted input: report, never a traceback.
        sys.stderr.write('ack3-read: could not read %s (%s: %s)\n' % (one_line(path), type(error).__name__, one_line(error)))
        return 1
    sys.stdout.buffer.write((text + '\n').encode('utf-8', 'replace'))
    return 0


# The preparation pass

def find_documents(source, excluded, deadline):
    found = []
    for directory, subdirectories, files in os.walk(source):
        relative = os.path.relpath(directory, source)
        relative = '' if relative == '.' else relative
        subdirectories[:] = sorted(name for name in subdirectories if name not in SKIPPED_DIRECTORIES
                                   and os.path.join(relative, name) not in excluded)
        found.extend(os.path.join(relative, name) for name in sorted(files)
                     if extension(name) in CONVERTED or extension(name) in OLD_FORMATS)
        if time.monotonic() > deadline:
            return found, True
    return found, False


def index(source, output, budget, excluded):
    deadline = time.monotonic() + budget
    source = os.path.abspath(source)
    documents, walk_stopped = find_documents(source, excluded, deadline)
    if not documents and not walk_stopped:
        return 0
    converted, skipped, written = [], [], 0

    def save(relative, body):
        target = os.path.join(output, relative + '.md')
        os.makedirs(os.path.dirname(target), exist_ok=True)
        header = 'Automatic text copy of %s; layout and formatting may be lost.' % os.path.join(source, relative)
        content = (header + '\n\n' + body + '\n').encode('utf-8', 'replace')
        with open(target, 'wb') as handle:
            handle.write(content)
        return len(content)

    for number, relative in enumerate(documents):
        if number >= MAX_DOCUMENTS:
            skipped.append((relative, 'not converted: more than %d documents' % MAX_DOCUMENTS))
        elif time.monotonic() > deadline:
            skipped.append((relative, 'not converted: the %g s time budget was used up' % budget))
        elif written >= MAX_ALL_TEXT_BYTES:
            skipped.append((relative, 'not converted: the %d MB limit for all copies was reached'
                            % (MAX_ALL_TEXT_BYTES // (1024 * 1024))))
        else:
            try:
                text, detail = convert(os.path.join(source, relative), deadline, PDF_SECONDS, follow=False, allow_html=False)
                written += save(relative, text)
                converted.append((relative, detail))
            except Note as note:
                try:
                    written += save(relative, str(note))
                except OSError as error:
                    skipped.append((relative, 'could not write the copy (%s)' % type(error).__name__))
                else:
                    skipped.append((relative, note.reason))
            except Skip as reason:
                skipped.append((relative, str(reason)))
            except Exception as error:  # Untrusted input: one line, and the pass goes on.
                skipped.append((relative, 'conversion failed (%s: %s)' % (type(error).__name__, one_line(error, 120))))

    lines = ['# Document text copies', '',
             'Automatic text copies of the PDF, Word, Excel, PowerPoint and OpenDocument files in %s, made before the '
             'audit. Each copy is in this folder at the same path plus `.md`. Copies may lose layout, images and '
             'formatting. To read a document you get later, run `ack3-read <file>`.' % source, '',
             'Limits: %d MB per file, %d documents, %g s in total.' % (MAX_FILE_BYTES // (1024 * 1024), MAX_DOCUMENTS, budget)]
    if walk_stopped:
        lines += ['', 'The search for documents stopped at the time budget; documents in other folders are missing here.']
    for title, entries in (('Converted', [(path, ' (%s)' % detail if detail else '') for path, detail in converted]),
                           ('Not converted', [(path, ': ' + reason) for path, reason in skipped])):
        if entries:
            lines += ['', '## %s (%d)' % (title, len(entries)), '']
            lines += ['- %s%s' % (one_line(path, 400), one_line(text, 400)) for path, text in sorted(entries)[:MAX_INDEX_ENTRIES]]
            if len(entries) > MAX_INDEX_ENTRIES:
                lines.append('- and %d more' % (len(entries) - MAX_INDEX_ENTRIES))
    os.makedirs(output, exist_ok=True)
    with open(os.path.join(output, 'INDEX.md'), 'wb') as handle:
        handle.write(('\n'.join(lines) + '\n').encode('utf-8', 'replace'))
    sys.stdout.write('{"converted": %d, "notConverted": %d}\n' % (len(converted), len(skipped)))
    return 0


def excluded_paths(name):
    text = sys.stdin.read() if name == '-' else open(name, encoding='utf-8', errors='surrogateescape').read()
    paths = set()
    for line in text.splitlines():
        path = line.strip().strip('/')
        while path.startswith('./'):
            path = path[2:]
        if path:
            paths.add(os.path.normpath(path))
    return paths


def main(argv):
    if len(argv) == 2 and not argv[1].startswith('--'):
        return read_one(argv[1])
    if len(argv) >= 4 and argv[1] == '--index':
        budget, excluded, rest = float(BUDGET_SECONDS), set(), argv[4:]
        while rest:
            option = rest.pop(0)
            if option == '--budget' and rest:
                budget = min(max(float(rest.pop(0)), 0.0), 600.0)
            elif option == '--exclude-from' and rest:
                excluded |= excluded_paths(rest.pop(0))
            else:
                break
        else:
            return index(argv[2], argv[3], budget, excluded)
    sys.stderr.write('usage: ack3-read FILE\n')
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv))
