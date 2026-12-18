import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../container/doc-text.py', import.meta.url))
const prepareSource = fileURLToPath(new URL('../container/prepare-source.sh', import.meta.url))
const roots = []
test.after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })
const scratch = () => { const root = mkdtempSync(join(tmpdir(), 'ack3-doc-text-')); roots.push(root); return root }
const write = (path, content) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content) }

// Documents are built here from XML text; no binary fixture is committed.
const makeZip = (path, files, zeros = {}) => {
  mkdirSync(dirname(path), { recursive: true })
  const result = spawnSync('python3', ['-I', '-c', [
    'import json, sys, zipfile',
    'spec = json.load(sys.stdin)',
    'with zipfile.ZipFile(spec["path"], "w", zipfile.ZIP_DEFLATED) as archive:',
    '    for name, text in spec["files"].items(): archive.writestr(name, text)',
    '    for name, size in spec["zeros"].items(): archive.writestr(name, bytes(size))',
  ].join('\n')], { input: JSON.stringify({ path, files, zeros }), encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
}
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const docx = path => makeZip(path, { 'word/document.xml': `<w:document ${W}><w:body>
  <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Vault design</w:t></w:r></w:p>
  <w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t xml:space="preserve">Deposits are </w:t></w:r><w:r><w:t>capped.</w:t></w:r><w:del><w:r><w:delText>Removed words.</w:delText></w:r></w:del></w:p>
  <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Only the owner pauses</w:t></w:r></w:p>
  <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Role</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Limit</w:t></w:r></w:p></w:tc></w:tr>
  <w:tr><w:tc><w:p><w:r><w:t>user|admin</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>100</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>` })
const A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
const P = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
const REL = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"'
const RT = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const slide = text => `<p:sld ${P} ${A}><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
const pptx = path => makeZip(path, {
  'ppt/presentation.xml': `<p:presentation ${P} ${R}><p:sldIdLst><p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`,
  'ppt/_rels/presentation.xml.rels': `<Relationships ${REL}><Relationship Id="rId2" Type="${RT}/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="${RT}/slide" Target="slides/slide2.xml"/></Relationships>`,
  'ppt/slides/slide1.xml': slide('Second in order'),
  'ppt/slides/slide2.xml': slide('Shown first'),
  'ppt/slides/_rels/slide2.xml.rels': `<Relationships ${REL}><Relationship Id="rId1" Type="${RT}/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
  'ppt/notesSlides/notesSlide1.xml': `<p:notes ${P} ${A}><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Speaker note</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
})
const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
const xlsx = path => makeZip(path, {
  'xl/workbook.xml': `<workbook ${S} ${R}><sheets><sheet name="Fees" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': `<Relationships ${REL}><Relationship Id="rId1" Type="${RT}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
  'xl/sharedStrings.xml': `<sst ${S}><si><t>Asset</t></si><si><r><t>Fe</t></r><r><t>e</t></r></si></sst>`,
  'xl/worksheets/sheet1.xml': `<worksheet ${S}><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>USDC</t></is></c><c r="B2"><v>0.3</v></c></row>
    <row r="4"><c r="C4" t="b"><v>1</v></c></row>
  </sheetData></worksheet>`,
})
const ODF = 'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"'
const odf = (path, body) => makeZip(path, { 'content.xml': `<office:document-content ${ODF}><office:body>${body}</office:body></office:document-content>` })
const odt = path => odf(path, `<office:text>
  <text:h text:outline-level="2">Fee model</text:h>
  <text:p>Fees are <text:span>0.3%</text:span><text:s text:c="2"/>at most.</text:p>
  <text:list><text:list-item><text:p>Item one</text:p></text:list-item></text:list>
  <table:table table:name="T"><table:table-row><table:table-cell><text:p>A</text:p></table:table-cell><table:table-cell><text:p>B</text:p></table:table-cell></table:table-row></table:table>
</office:text>`)

// A tiny PDF with one line of text per page; null makes a page without text, as a scan has.
function pdf(pages) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  const kids = []
  for (const text of pages) {
    const stream = text === null ? '' : `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length} 0 R >>`)
    kids.push(`${objects.length} 0 R`)
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`
  let body = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = body.length
    body += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset
  })
  const xref = body.length
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`
  return `${body}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
}
// Without poppler-utils the PDF tests use a stand-in that prints each page's text and a form feed.
const realPdftotext = spawnSync('pdftotext', ['-v'], { encoding: 'utf8' }).status === 0
const pdfBin = (() => {
  const bin = join(scratch(), 'bin')
  write(join(bin, 'pdftotext'), [
    '#!/usr/bin/env python3', 'import re, sys',
    'data = open(sys.argv[-2], encoding="latin-1").read()',
    'pages = [re.findall(r"\\((.*)\\) Tj", stream) for stream in re.findall(r"stream\\n(.*?)\\nendstream", data, re.S)]',
    'sys.stdout.write("".join(" ".join(page) + "\\n\\f" for page in pages))', ''].join('\n'))
  chmodSync(join(bin, 'pdftotext'), 0o755)
  return bin
})()
const slowBin = (() => {
  const bin = join(scratch(), 'slow')
  write(join(bin, 'pdftotext'), '#!/bin/sh\nexec sleep 30\n')
  chmodSync(join(bin, 'pdftotext'), 0o755)
  return bin
})()
const pdfPath = realPdftotext ? process.env.PATH : `${pdfBin}:${process.env.PATH}`
const run = (args, options = {}) => spawnSync('python3', ['-I', script, ...args], {
  encoding: 'utf8', timeout: 20_000, ...options, env: { ...process.env, PATH: pdfPath, ...options.env },
})

test('reads DOCX paragraphs, headings, lists and tables, without deleted text or tab stops', () => {
  const root = scratch()
  docx(join(root, 'spec.docx'))
  const result = run([join(root, 'spec.docx')])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '# Vault design\n\nDeposits are capped.\n\n- Only the owner pauses\n\n| Role | Limit |\n| --- | --- |\n| user\\|admin | 100 |\n')
})

test('reads PPTX slides in presentation order with speaker notes', () => {
  const root = scratch()
  pptx(join(root, 'deck.pptx'))
  const result = run([join(root, 'deck.pptx')])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '## Slide 1\n\nShown first\n\nNotes: Speaker note\n\n## Slide 2\n\nSecond in order\n')
})

test('reads XLSX sheets as Markdown tables with shared, inline and boolean values', () => {
  const root = scratch()
  xlsx(join(root, 'fees.xlsx'))
  const result = run([join(root, 'fees.xlsx')])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '## Sheet: Fees\n\n| Asset | Fee |  |\n| --- | --- | --- |\n| USDC | 0.3 |  |\n|  |  | TRUE |\n')
})

test('reads ODT, ODS and ODP', () => {
  const root = scratch()
  odt(join(root, 'spec.odt'))
  odf(join(root, 'fees.ods'), `<office:spreadsheet><table:table table:name="Fees">
    <table:table-row><table:table-cell><text:p>Asset</text:p></table:table-cell><table:table-cell table:number-columns-repeated="1000"/></table:table-row>
    <table:table-row table:number-rows-repeated="2"><table:table-cell table:number-columns-repeated="2"><text:p>x</text:p></table:table-cell></table:table-row>
    <table:table-row table:number-rows-repeated="1048000"><table:table-cell table:number-columns-repeated="16384"/></table:table-row>
  </table:table></office:spreadsheet>`)
  odf(join(root, 'deck.odp'), `<office:presentation><draw:page draw:name="p1"><draw:frame><draw:text-box><text:p>Title slide</text:p></draw:text-box></draw:frame>
    <presentation:notes><draw:frame><draw:text-box><text:p>Say hello</text:p></draw:text-box></draw:frame></presentation:notes></draw:page></office:presentation>`)
  assert.equal(run([join(root, 'spec.odt')]).stdout, '## Fee model\n\nFees are 0.3%  at most.\n\n- Item one\n\n| A | B |\n| --- | --- |\n')
  assert.equal(run([join(root, 'fees.ods')]).stdout, '## Sheet: Fees\n\n| Asset |  |\n| --- | --- |\n| x | x |\n| x | x |\n')
  assert.equal(run([join(root, 'deck.odp')]).stdout, '## Slide 1\n\nTitle slide\n\nNotes: Say hello\n')
})

test(`reads a PDF page by page and replaces a scan with a note (${realPdftotext ? 'real pdftotext' : 'pdftotext stand-in'})`, () => {
  const root = scratch()
  write(join(root, 'paper.pdf'), pdf(['Vault fees are capped at one percent.', 'Withdrawals wait one day.']))
  write(join(root, 'scan.pdf'), pdf([null, null, null]))
  const paper = run([join(root, 'paper.pdf')])
  assert.equal(paper.status, 0, paper.stderr)
  assert.match(paper.stdout, /^## Page 1\n\nVault fees are capped at one percent\.\n\n## Page 2\n\nWithdrawals wait one day\.\n$/)
  const scan = run([join(root, 'scan.pdf')])
  assert.equal(scan.status, 1)
  assert.equal(scan.stderr, 'ack3-read: Scanned PDF with no text layer. Convert it with OCR before the audit if it matters; Claude agents can open the PDF directly.\n')
})

test('ack3-read reads HTML without scripts or styles, and names what it cannot read', () => {
  const root = scratch()
  write(join(root, 'page.html'), '<html><head><title>Docs</title><style>p{color:red}</style><script>alert("x")</script></head>'
    + '<body><h2>Fees &amp; limits</h2><p>Fees are   <b>capped</b>.</p><ul><li>One</li><li>Two</li></ul></body></html>')
  const page = run([join(root, 'page.html')])
  assert.equal(page.status, 0, page.stderr)
  assert.equal(page.stdout, 'Docs\n\n## Fees & limits\n\nFees are capped.\n\n- One\n\n- Two\n')
  write(join(root, 'old.xls'), 'binary')
  const old = run([join(root, 'old.xls')])
  assert.equal(old.status, 1)
  assert.equal(old.stderr, 'ack3-read: The old Excel format (.xls) is not converted. Save it as XLSX or PDF before the audit.\n')
  write(join(root, 'image.png'), 'binary')
  const other = run([join(root, 'image.png')])
  assert.equal(other.status, 1)
  assert.equal(other.stderr.split('\n').length, 2)
  assert.match(other.stderr, /^ack3-read: \.png files are not supported\. ack3-read reads PDF, DOCX, PPTX, XLSX, ODT, ODP, ODS and HTML/)
  assert.equal(run([join(root, 'missing.pdf')]).stderr, `ack3-read: no such file: ${join(root, 'missing.pdf')}\n`)
})

test('skips a part that unpacks past its limit, without unpacking it', () => {
  const root = scratch()
  makeZip(join(root, 'bomb.docx'), {}, { 'word/document.xml': 17 * 1024 * 1024 })
  const result = run([join(root, 'bomb.docx')])
  assert.equal(result.status, 1)
  assert.equal(result.stderr, 'ack3-read: word/document.xml unpacks to more than 16 MB\n')
  makeZip(join(root, 'entity.docx'), { 'word/document.xml': `<!DOCTYPE d [<!ENTITY a "aaaa">]><w:document ${W}><w:body><w:p><w:r><w:t>&a;</w:t></w:r></w:p></w:body></w:document>` })
  assert.equal(run([join(root, 'entity.docx')]).stderr, 'ack3-read: word/document.xml declares a DTD or entities\n')
})

test('the preparation pass writes copies and an index, and lists every skipped document with its reason', () => {
  const root = scratch()
  const source = join(root, 'source'), output = join(root, 'doc-text')
  docx(join(source, 'docs/spec.docx'))
  xlsx(join(source, 'docs/fees.xlsx'))
  write(join(source, 'docs/paper.pdf'), pdf(['Vault fees are capped at one percent.']))
  write(join(source, 'docs/scan.pdf'), pdf([null, null]))
  write(join(source, 'docs/old.doc'), 'binary')
  write(join(source, 'big.pdf'), '')
  truncateSync(join(source, 'big.pdf'), 51 * 1024 * 1024)
  write(join(source, 'site/index.html'), '<p>Pages stay as they are.</p>')
  docx(join(source, '.git/x.docx'))
  docx(join(source, 'node_modules/pkg/y.docx'))
  docx(join(source, 'lib/dependency/z.docx'))
  write(join(source, 'README.md'), '# Readme\n')
  const result = run(['--index', source, output, '--exclude-from', '-'], { input: 'lib/dependency\n' })
  assert.equal(result.status, 0, result.stderr)
  const copy = readFileSync(join(output, 'docs/spec.docx.md'), 'utf8')
  assert.equal(copy.split('\n')[0], `Automatic text copy of ${join(source, 'docs/spec.docx')}; layout and formatting may be lost.`)
  assert.match(copy, /\n\n# Vault design\n/)
  assert.match(readFileSync(join(output, 'docs/paper.pdf.md'), 'utf8'), /Vault fees are capped at one percent\./)
  assert.match(readFileSync(join(output, 'docs/fees.xlsx.md'), 'utf8'), /\| USDC \| 0\.3 \|/)
  assert.match(readFileSync(join(output, 'docs/scan.pdf.md'), 'utf8'), /\n\nScanned PDF with no text layer\. Convert it with OCR before the audit if it matters; Claude agents can open the PDF directly\.\n$/)
  assert.match(readFileSync(join(output, 'docs/old.doc.md'), 'utf8'), /\n\nThe old Word format \(\.doc\) is not converted\. Save it as DOCX or PDF before the audit\.\n$/)
  for (const absent of ['big.pdf.md', 'site', '.git', 'node_modules', 'lib']) assert.equal(existsSync(join(output, absent)), false, absent)
  const index = readFileSync(join(output, 'INDEX.md'), 'utf8')
  assert.match(index, /## Converted \(3\)\n\n- docs\/fees\.xlsx\n- docs\/paper\.pdf \(1 page\)\n- docs\/spec\.docx\n/)
  assert.match(index, /## Not converted \(3\)\n\n- big\.pdf: larger than the 50 MB limit\n- docs\/old\.doc: old Word format; save it as DOCX or PDF\n- docs\/scan\.pdf: scanned PDF with no text layer; needs OCR\n/)
  assert.doesNotMatch(index, /index\.html|x\.docx|y\.docx|z\.docx/)
})

test('the pass stops at the document count and the time budget, and creates nothing for a source without documents', () => {
  const root = scratch()
  const many = join(root, 'many')
  for (let index = 0; index < 201; index += 1) write(join(many, `d${String(index).padStart(3, '0')}.doc`), 'binary')
  const counted = run(['--index', many, join(root, 'many-out')])
  assert.equal(counted.status, 0, counted.stderr)
  assert.equal(existsSync(join(root, 'many-out/d199.doc.md')), true)
  assert.equal(existsSync(join(root, 'many-out/d200.doc.md')), false)
  assert.match(readFileSync(join(root, 'many-out/INDEX.md'), 'utf8'), /- d200\.doc: not converted: more than 200 documents\n/)

  const slow = join(root, 'slow')
  write(join(slow, 'a.pdf'), pdf(['First']))
  write(join(slow, 'b.pdf'), pdf(['Second']))
  const started = Date.now()
  const timed = run(['--index', slow, join(root, 'slow-out'), '--budget', '1'], { env: { PATH: `${slowBin}:${process.env.PATH}` } })
  assert.equal(timed.status, 0, timed.stderr)
  assert.ok(Date.now() - started < 5_000)
  const index = readFileSync(join(root, 'slow-out/INDEX.md'), 'utf8')
  assert.match(index, /- a\.pdf: pdftotext took longer than 1 s\n/)
  assert.match(index, /- b\.pdf: not converted: the 1 s time budget was used up\n/)

  const plain = join(root, 'plain')
  write(join(plain, 'README.md'), '# Readme\n')
  write(join(plain, 'src/A.sol'), 'contract A {}\n')
  assert.equal(run(['--index', plain, join(root, 'plain-out')]).status, 0)
  assert.equal(existsSync(join(root, 'plain-out')), false)
})

// prepare-source.sh runs the pass as the agent user after it verifies the source.
function sourcePackage(root, files) {
  const staging = join(root, 'staging'), workspace = join(root, 'workspace')
  mkdirSync(join(workspace, 'private'), { recursive: true })
  for (const [path, content] of Object.entries(files)) write(join(staging, path), content)
  const git = (args, env = {}) => {
    const result = spawnSync('git', args, { encoding: 'utf8', env: { ...process.env, ...env } })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const env = { GIT_DIR: join(root, 'tree.git'), GIT_WORK_TREE: staging, GIT_INDEX_FILE: join(root, 'tree.index') }
  git(['init', '--bare', '--quiet', env.GIT_DIR])
  git(['add', '--all', '--force'], env)
  git(['rm', '-r', '--cached', '-f', '--quiet', '--', 'lib/dependency'], env)
  git(['update-index', '--add', '--cacheinfo', '160000', 'c'.repeat(40), 'lib/dependency'], env)
  const tree = git(['write-tree'], env)
  write(join(staging, '.ack3-source-package.json'), JSON.stringify({
    schemaVersion: 2, commit: 'a'.repeat(40), tree, gitlinks: [{ commit: 'c'.repeat(40), path: 'lib/dependency' }] }))
  const tar = spawnSync('tar', ['-cf', '-', '-C', staging, '.'], { encoding: null })
  const zstd = spawnSync('zstd', ['-q', '-o', join(workspace, 'private/source.tar.zst')], { input: tar.stdout })
  assert.equal(zstd.status, 0)
  const reader = join(root, 'ack3-read')
  write(reader, `#!/bin/sh\nexec python3 -I '${script}' "$@"\n`)
  chmodSync(reader, 0o755)
  const prepared = spawnSync('/bin/sh', [prepareSource], { encoding: 'utf8', env: { ...process.env, PATH: pdfPath,
    ACK3_EXPECTED_COMMIT: 'a'.repeat(40), ACK3_EXPECTED_TREE: tree, ACK3_WORKSPACE_ROOT: workspace, ACK3_READ: reader,
    ACK3_SOURCE_OWNER: `${process.getuid()}:${process.getgid()}` } })
  assert.equal(prepared.status, 0, prepared.stderr)
  return workspace
}

test('source preparation makes the copies, skips submodules, and leaves no folder when there are no documents', () => {
  const withDocuments = sourcePackage(scratch(), { 'docs/old.doc': 'binary', 'src/A.sol': 'contract A {}\n', 'lib/dependency/z.doc': 'binary' })
  assert.match(readFileSync(join(withDocuments, 'doc-text/INDEX.md'), 'utf8'), /- docs\/old\.doc: old Word format/)
  assert.equal(existsSync(join(withDocuments, 'doc-text/docs/old.doc.md')), true)
  assert.equal(existsSync(join(withDocuments, 'doc-text/lib')), false)
  const without = sourcePackage(scratch(), { 'src/A.sol': 'contract A {}\n', 'lib/dependency/z.doc': 'binary' })
  assert.equal(existsSync(join(without, 'source/src/A.sol')), true)
  assert.equal(existsSync(join(without, 'doc-text')), false)
})
