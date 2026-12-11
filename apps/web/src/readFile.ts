/// <reference types="vite/client" />

export async function readFile(file: File): Promise<string> {
  if (file.size > 5 * 1024 * 1024) throw Error('文件超过 5 MB，请直接粘贴本次作业说明。')
  const type = file.name.split('.').pop()?.toLowerCase()
  if (type === 'txt' || type === 'md') return file.text()
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (type === 'eml') {
    const { default: PostalMime } = await import('postal-mime')
    const email = await PostalMime.parse(bytes)
    const body = email.text || new DOMParser().parseFromString(email.html || '', 'text/html').body.innerText
    return [email.subject && '主题：' + email.subject, body].filter(Boolean).join('\n')
  }
  if (type === 'docx') {
    const { unzipSync, strFromU8 } = await import('fflate')
    const content = unzipSync(bytes, {
      filter: entry => entry.name === 'word/document.xml' && entry.originalSize <= 10000000,
    })['word/document.xml']
    if (!content) throw Error('无法读取 Word 正文，请粘贴文本。')
    const xml = new DOMParser().parseFromString(strFromU8(content), 'application/xml')
    return Array.from(xml.getElementsByTagNameNS('*', 'p'), p => p.textContent).join('\n')
  }
  if (type === 'pdf') {
    const pdf = await import('pdfjs-dist')
    pdf.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default
    const task = pdf.getDocument({ data: bytes })
    try {
      const doc = await task.promise
      const pages = []
      if (doc.numPages > 50) throw Error('文档超过 50 页，请粘贴本次作业说明。')
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i)
        const { items } = await page.getTextContent()
        pages.push(items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : '') : '').join(''))
      }
      return pages.join('\n')
    } finally {
      await task.destroy()
    }
  }
  throw Error('请选择 TXT、MD、DOCX、PDF 或 EML 文件。')
}
