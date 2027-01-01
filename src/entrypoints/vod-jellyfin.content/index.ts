import type { VodKey } from '@/types/constants'

import { defineContentScript } from '#imports'

import { MATCHES } from '@/constants/matches'
import { logger } from '@/utils/logger'
import { checkVodEnable } from '@/utils/extension/checkVodEnable'
import { NCOPatcher } from '@/ncoverlay/patcher'

import './style.css'

const vod: VodKey = 'jellyfin'

export default defineContentScript({
  matches: MATCHES[vod],
  runAt: 'document_end',
  main: () => void main(),
})

interface JellyfinServer {
  Id?: string
  UserId?: string
  AccessToken?: string
  ManualAddress?: string
  LocalAddress?: string
}

interface JellyfinItem {
  Name?: string
  SeriesName?: string
  SeasonName?: string
  ParentIndexNumber?: number
  IndexNumber?: number
  Type?: string
  ProductionYear?: number
  RunTimeTicks?: number
}

interface JellyfinSession {
  UserId?: string
  DeviceId?: string
  NowPlayingItem?: JellyfinItem
}

let sessionDebug = 'sessions 未実行'

/** /web/ より前を API のベースパスとする（リバースプロキシのサブパス対応） */
function getApiBase(): string {
  const { pathname } = location
  const idx = pathname.lastIndexOf('/web/')
  return idx >= 0 ? pathname.slice(0, idx) : ''
}

function getServer(): JellyfinServer | null {
  try {
    const raw = localStorage.getItem('jellyfin_credentials')
    if (!raw) return null
    const servers = (JSON.parse(raw) as { Servers?: JellyfinServer[] }).Servers
    // 現在表示中のオリジンと一致するサーバーの資格情報だけを使う
    return (
      servers?.find((s) => {
        if (!s.AccessToken || !s.UserId) return false
        const addrs = [s.ManualAddress, s.LocalAddress].filter(Boolean)
        if (!addrs.length) return true
        return addrs.some((a) => {
          try {
            return new URL(a as string).origin === location.origin
          } catch {
            return false
          }
        })
      }) ?? null
    )
  } catch {
    return null
  }
}

function getItemId(): string | null {
  // 再生画面は #/video?id=<itemId> 形式
  const hash = location.hash
  const q = hash.indexOf('?')
  if (q < 0) return null
  return new URLSearchParams(hash.slice(q + 1)).get('id')
}

async function fetchItem(): Promise<JellyfinItem | null> {
  const server = getServer()
  if (!server?.AccessToken || !server.UserId) return null
  const headers = {
    Authorization: `MediaBrowser Token="${server.AccessToken}"`,
  }

  try {
    const itemId = getItemId()
    if (itemId) {
      const res = await fetch(
        `${getApiBase()}/Users/${encodeURIComponent(server.UserId)}/Items/${encodeURIComponent(itemId)}`,
        { headers }
      )
      if (res.ok) {
        sessionDebug = 'itemId から取得'
        return (await res.json()) as JellyfinItem
      }
    }

    // Jellyfin 12 では再生画面の URL に itemId が入らないため、
    // このブラウザーの deviceId に一致するセッションから取得する
    const deviceId = localStorage.getItem('_deviceId2')?.trim()
    if (!deviceId) {
      sessionDebug = 'sessions: _deviceId2 なし'
      debugBadge(`NCO jellyfin: ${sessionDebug}`)
      return null
    }
    const res = await fetch(
      `${getApiBase()}/Sessions?deviceId=${encodeURIComponent(deviceId)}`,
      { headers }
    )
    sessionDebug = `sessions ${res.status}`
    debugBadge(`NCO jellyfin: ${sessionDebug}`)
    if (!res.ok) return null

    const sessions = (await res.json()) as JellyfinSession[]
    const deviceMatches = sessions.filter((s) => s.DeviceId === deviceId)
    const mine = deviceMatches.filter(
      (s) => s.UserId === server.UserId && s.NowPlayingItem?.Name
    )
    sessionDebug = `sessions ${res.status}/${sessions.length}, device ${deviceMatches.length}, mine ${mine.length}`
    debugBadge(`NCO jellyfin: ${sessionDebug}, title=${document.title}`)
    return mine[0]?.NowPlayingItem ?? null
  } catch (err) {
    sessionDebug = 'item/session 取得例外'
    logger.error('jellyfin fetchItem', err)
    return null
  }
}

function parseJellyfinTitle(title: string): JellyfinItem | null {
  // setTitle() は PremiereDate がある場合、末尾に (YYYY) を付ける
  const normalized = title
    .normalize('NFKC')
    .replace(/\s+\(\d{4}\)$/, '')
    .trim()
  const match = normalized.match(
    /^(.*?)\s*-\s*S(\d+):E(\d+)(?:-\d+)?\s*-\s*(.+)$/
  )
  if (!match) return null

  const [, series, season, episode, name] = match
  const seriesName = series?.trim()
  const itemName = name?.trim()
  if (!seriesName || !itemName) return null

  return {
    Name: itemName,
    SeriesName: seriesName,
    ParentIndexNumber: Number(season),
    IndexNumber: Number(episode),
    Type: 'Episode',
  }
}

function getTitleFallback(): JellyfinItem | null {
  const titles = [
    document.body.querySelector<HTMLElement>('.osdTitle')?.textContent?.trim(),
    document.title.trim(),
    document.body.querySelector<HTMLElement>('.pageTitle')?.textContent?.trim(),
  ].filter((title): title is string => !!title)

  for (const title of titles) {
    const item = parseJellyfinTitle(title)
    if (item) return item
  }

  // S/E 形式でない旧 UI では、空でないタイトルをそのまま使う
  const title = titles.find((value) => value !== 'Jellyfin')
  return title ? { Name: title } : null
}

function buildInput(item: JellyfinItem): string | null {
  const name = item.Name?.trim()
  if (!name) return null
  if (!item.SeriesName) return name

  const season =
    item.ParentIndexNumber && 1 < item.ParentIndexNumber
      ? ` 第${item.ParentIndexNumber}期`
      : ''
  // Name に「第40話」のような通し話数が含まれる場合はそちらを優先し、
  // シーズン内話数 (IndexNumber) と二重にしない
  const episode =
    item.IndexNumber && !/第\d+話/.test(name)
      ? ` 第${item.IndexNumber}話`
      : ''
  return `${item.SeriesName}${season}${episode} ${name}`
}

function debugBadge(text: string) {
  let el = document.getElementById('nco-jellyfin-debug')
  if (!el) {
    el = document.createElement('div')
    el.id = 'nco-jellyfin-debug'
    el.style.cssText =
      'position:fixed;left:8px;bottom:8px;z-index:99999;background:rgba(0,0,0,.8);color:#0f0;font-size:12px;padding:4px 8px;border-radius:4px;max-width:90vw;word-break:break-all'
    document.body.appendChild(el)
  }
  el.textContent = text
}

async function main() {
  debugBadge('NCO jellyfin: start')
  if (!(await checkVodEnable(vod))) {
    debugBadge('NCO jellyfin: vod disabled')
    return
  }
  // ドメイン不定のため matches は /web/ パスで広く拾い、
  // Jellyfin のログイン情報がある場合のみ有効化する。
  // 未ログインで開いた場合も、ログイン後に拾えるよう少し待つ
  for (let i = 0; !getServer() && i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000))
  }
  if (!getServer()) {
    debugBadge('NCO jellyfin: no credentials')
    return
  }
  debugBadge('NCO jellyfin: watching')

  logger.log('vod', vod)

  const patcher = new NCOPatcher(vod, {
    getInfo: async (nco) => {
      let item = await fetchItem()
      for (let i = 0; !item && i < 5; i++) {
        await new Promise((r) => setTimeout(r, 2000))
        item = await fetchItem()
      }

      const duration =
        (item?.RunTimeTicks ? item.RunTimeTicks / 10_000_000 : 0) ||
        nco.video.duration ||
        0

      if (!item?.Name) {
        item = getTitleFallback()
      }

      const input = item ? buildInput(item) : null
      if (!input) {
        debugBadge(
          `NCO jellyfin: no item, ${sessionDebug}, title=${document.title}`
        )
        return null
      }

      logger.log('jellyfin item', item)
      logger.log('input', input)
      debugBadge(`NCO jellyfin: ${input} | ${sessionDebug}`)
      logger.log('duration', duration)

      return { input, duration }
    },
    appendCanvas: (video, canvas) => {
      const container =
        video.closest<HTMLElement>('.videoPlayerContainer') ??
        video.parentElement
      container?.appendChild(canvas)
    },
  })

  const obs_config: MutationObserverInit = {
    childList: true,
    subtree: true,
  }
  const scan = async () => {
    if (patcher.nco) {
      if (!patcher.nco.video.isConnected) {
        await patcher.dispose()
      }
    } else if (location.hash.startsWith('#/video')) {
      const video = document.body.querySelector<HTMLVideoElement>(
        '.videoPlayerContainer video, video.htmlvideoplayer'
      )

      if (video) {
        debugBadge('NCO jellyfin: video found')
        await patcher.setVideo(video)
      }
    }
  }
  const obs = new MutationObserver(async () => {
    obs.disconnect()
    try {
      await scan()
    } finally {
      obs.observe(document.body, obs_config)
    }
  })

  obs.observe(document.body, obs_config)
  await scan()
}
