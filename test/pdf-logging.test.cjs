const { test } = require('node:test')
const assert = require('node:assert/strict')
const { PDFDocument, PDFName, PDFHexString } = require('pdf-lib')
const { Jimp } = require('jimp')
const { LoggerProxy } = require('n8n-workflow')
const { performOCR } = require('../dist/nodes/TesseractNode/operations')

async function pdfWithColorSpace(kind) {
  const document = await PDFDocument.create()
  const page = document.addPage()
  // PDFs may contain an identifier array in the trailer. A PDFArray retains a
  // reference to its PDFContext, yielding a cycle when logged as JSON.
  document.context.trailerInfo.ID = document.context.obj([
    PDFHexString.of('0123456789abcdef0123456789abcdef'),
    PDFHexString.of('0123456789abcdef0123456789abcdef'),
  ])

  function addImage(key, colorSpace, bitsPerComponent, pixels) {
    const stream = document.context.flateStream(Uint8Array.from(pixels), {
      Type: 'XObject',
      Subtype: 'Image',
      Width: 1,
      Height: 1,
      BitsPerComponent: bitsPerComponent,
      ColorSpace: colorSpace,
    })
    page.node.setXObject(PDFName.of(key), document.context.register(stream))
  }

  // A supported grayscale XObject must still reach OCR in the same PDF.
  addImage('Gray', PDFName.of('DeviceGray'), 8, [51])
  if (kind === 'inline-indexed') {
    const inline = document.context.obj([
      PDFName.of('Indexed'), PDFName.of('DeviceRGB'), 1,
      PDFHexString.of('000000ffffff'),
    ])
    addImage('InlineIndexed', inline, 1, [0])
  } else if (kind === 'indirect-calgray') {
    const calgray = document.context.obj([
      PDFName.of('CalGray'), { WhitePoint: [1, 1, 1] },
    ])
    addImage('IndirectCalGray', document.context.register(calgray), 8, [51])
  }
  return Buffer.from(await document.save({ useObjectStreams: false }))
}

async function runOCR(buffer) {
  const logs = []
  const serialize = (level) => (message, meta) =>
    logs.push(JSON.parse(JSON.stringify({ level, message, meta })))
  LoggerProxy.init({
    debug: serialize('debug'),
    warn: serialize('warn'),
    info: serialize('info'),
    error: serialize('error'),
  })
  const item = { json: {}, binary: { data: { mimeType: 'application/pdf', fileName: 'synthetic.pdf' } } }
  const images = []
  const worker = {
    async recognize(image) {
      images.push(await Jimp.read(image))
      return { data: { text: 'synthetic OCR', confidence: 100 } }
    },
  }
  const context = {
    logger: LoggerProxy,
    getInputData: () => [item],
    helpers: {
      getBinaryDataBuffer: async () => buffer,
      prepareBinaryData: async (data, fileName, mimeType) => ({
        data: data.toString('base64'), fileName, mimeType,
      }),
    },
  }
  const output = await performOCR.call(context, worker, item, 0, 'data', {
    timeout: 0, minConfidence: 0,
  })
  return { output, images, logs }
}

function checkGrayscale({ output, images }) {
  assert.equal(output.length, 1)
  assert.equal(images.length, 1)
  assert.equal(images[0].bitmap.width, 1)
  assert.equal(images[0].bitmap.height, 1)
  assert.equal(output[0].binary.ocr.mimeType, 'image/png')
  assert.equal(output[0].json.text, 'synthetic OCR')
}

test('PDF with a normal grayscale image and an ID trailer', async () => {
  checkGrayscale(await runOCR(await pdfWithColorSpace('supported')))
})

test('inline color-space array does not break JSON metadata logging', async () => {
  const result = await runOCR(await pdfWithColorSpace('inline-indexed'))
  checkGrayscale(result)
  assert.ok(result.logs.some(log => log.level === 'warn' &&
    log.message === 'unhandled zlib-compressed image data'))
})

test('unsupported referenced color-space array does not break JSON warning logging', async () => {
  const result = await runOCR(await pdfWithColorSpace('indirect-calgray'))
  checkGrayscale(result)
  assert.ok(result.logs.some(log => log.level === 'warn' &&
    log.message === 'unhandled indexed/palette image data'))
})
