import { fileName } from '../chat/deliverables'

const types = [
  ['pdf', /^(pdf)$/],
  ['word', /^(docx?|odt|pages|rtf|epub)$/],
  ['sheet', /^(xlsx?|xlsm|ods|numbers|csv|tsv)$/],
  ['slides', /^(pptx?|odp|key)$/],
  ['markdown', /^(md|mdx|markdown)$/],
  ['image', /^(png|jpe?g|gif|webp|avif|bmp|ico|tiff?|heic|heif|svg)$/],
  ['video', /^(mp4|mov|m4v|webm|mkv|avi|mpe?g)$/],
  ['html', /^(html?)$/],
  ['code', /^(txt|log|json|ya?ml|toml|xml|tsx?|jsx?|[cm]js|css|scss|py|sh|sql|rs|go|rb|java|cpp|c|h)$/],
] as const

const letters = { pdf: 'PDF', word: 'W', slides: 'P', markdown: 'MD', html: 'HTML', code: '</>' } as const

function extension(path: string) {
  const name = fileName(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export function fileFormat(path: string) {
  const ext = extension(path)
  return ext === 'md' || ext === 'mdx' ? 'MARKDOWN' : ext.toUpperCase()
}

export function FileTypeIcon({ path, small = false }: { path: string; small?: boolean }) {
  const ext = extension(path)
  const type = types.find(([, pattern]) => pattern.test(ext))?.[0] ?? 'file'
  const label = type in letters ? letters[type as keyof typeof letters] : undefined
  return <span className={small ? 'file-type-icon file-type-icon-small' : 'file-type-icon file-type-icon-tray'}
    data-file-type={type} aria-hidden="true">
    <svg viewBox="0 0 24 28" focusable="false">
      <path className="file-type-paper" d="M5 1h9.5L22 8.5V24a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3V4a3 3 0 0 1 3-3Z" />
      <path className="file-type-fold" d="M14.5 1v5.5a2 2 0 0 0 2 2H22Z" />
      {label ? <text className="file-type-letters" x="12" y="20" textAnchor="middle" fontSize={label.length > 2 ? 6.5 : 10}>{label}</text>
        : type === 'sheet' ? <path className="file-type-lines" d="M7 12.5h10v9H7zM7 17h10m-5-4.5v9" />
          : type === 'image' ? <path className="file-type-lines" d="M7 13h10v8H7zM7 19l3-3 2.5 2 2-2 2.5 2" />
            : type === 'video' ? <path className="file-type-solid" d="M9 12.5 17 17l-8 4.5z" />
              : <path className="file-type-lines" d="M8 14h8m-8 3.5h8m-8 3.5h6" />}
    </svg>
  </span>
}
