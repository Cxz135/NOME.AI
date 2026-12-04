const REASON_LABELS = {
  edit: 'Edited',
  title_edit: 'Title edited',
  ai_organize: 'AI organised',
  undo: 'Undo checkpoint',
}

const REASON_LABELS_ZH = {
  edit: '内容编辑',
  title_edit: '标题修改',
  ai_organize: '整理更新',
  undo: '撤回恢复',
}

export default function VersionHistory({ versions = [], currentVersion, locale = 'en' }) {
  const zh = locale === 'zh'
  const reasonMap = zh ? REASON_LABELS_ZH : REASON_LABELS
  return (
    <details className="border-t border-whisper-line pt-3 mt-4 text-xs text-warm-stone">
      <summary className="cursor-pointer font-medium text-deep-ink select-none">
        {zh ? `版本记录（${versions.length}）` : `Version history (${versions.length})`}
      </summary>
      <ol className="mt-2 flex flex-col gap-1.5">
        {[...versions].reverse().map((snapshot) => (
          <li key={`${snapshot.version}-${snapshot.changedAt}-${snapshot.reason}`} className="flex items-start justify-between gap-3 rounded-comp bg-warm-paper px-2.5 py-2">
            <span>
              <span className="font-medium text-deep-ink">{zh ? `版本 ${snapshot.version}` : `Version ${snapshot.version}`}</span>
              <span className="ml-1">· {reasonMap[snapshot.reason] || snapshot.reason}</span>
            </span>
            <time className="font-mono text-[10px] text-right" dateTime={snapshot.changedAt}>{snapshot.changedAt}</time>
          </li>
        ))}
        <li className="flex items-center justify-between rounded-comp bg-teal-tint px-2.5 py-2">
          <span className="font-medium text-deep-teal">{zh ? `版本 ${currentVersion}` : `Version ${currentVersion}`}</span>
          <span>{zh ? '当前版本' : 'Current'}</span>
        </li>
      </ol>
    </details>
  )
}
