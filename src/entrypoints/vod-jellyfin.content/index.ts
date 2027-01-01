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
      if (res.ok) return (await res.json()) as JellyfinItem
    }

    // Jellyfin 12 では再生画面の URL に itemId が入らないため、
    // セッションの NowPlayingItem から取得する
    const res = await fetch(`${getApiBase()}/Sessions`, { headers })
    debugBadge(`NCO jellyfin: sessions ${res.status}`)
    if (!res.ok) return null
    const sessions = (await res.json()) as {
      UserId?: string
      NowPlayingItem?: JellyfinItem
    }[]
    const mine = sessions.filter(
      (s) => s.UserId === server.UserId && s.NowPlayingItem?.Name
    )
    debugBadge(
      `NCO jellyfin: sessions ${sessions.length}, mine ${mine.length}, title=${document.title}`
    )
    return mine[0]?.NowPlayingItem ?? null
  } catch (err) {
    logger.error('jellyfin fetchItem', err)
    return null
  }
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
        // API が使えない場合は OSD のタイトル表示にフォールバック
        const osdTitle =
          document.body.querySelector<HTMLElement>('.osdTitle')?.textContent ??
          document.title.replace(/\s*-\s*S\d+:E\d+\s*-\s*/, ' ')
        debugBadge(`NCO jellyfin: no item, osd=${osdTitle ?? 'none'}`)
        return osdTitle ? { input: osdTitle, duration } : null
      }

      let input: string
      if (item.SeriesName) {
        const season =
          item.ParentIndexNumber && 1 < item.ParentIndexNumber
            ? ` 第${item.ParentIndexNumber}期`
            : ''
        // Name に「第40話」のような通し話数が含まれる場合はそちらを優先し、
        // シーズン内話数 (IndexNumber) と二重にしない
        const episode =
          item.IndexNumber && !/第\d+話/.test(item.Name)
            ? ` 第${item.IndexNumber}話`
            : ''
        input = `${item.SeriesName}${season}${episode} ${item.Name}`
      } else {
        input = item.Name
      }

      logger.log('jellyfin item', item)
      logger.log('input', input)
      debugBadge(`NCO jellyfin: ${input}`)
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
