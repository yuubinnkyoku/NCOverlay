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
  const idx = pathname.indexOf('/web/')
  return idx >= 0 ? pathname.slice(0, idx) : ''
}

function getServer(): JellyfinServer | null {
  try {
    const raw = localStorage.getItem('jellyfin_credentials')
    if (!raw) return null
    const servers = (JSON.parse(raw) as { Servers?: JellyfinServer[] }).Servers
    return servers?.find((s) => s.AccessToken && s.UserId) ?? null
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
  const itemId = getItemId()
  if (!server?.AccessToken || !server.UserId || !itemId) return null

  try {
    const res = await fetch(
      `${getApiBase()}/Users/${server.UserId}/Items/${itemId}`,
      {
        headers: {
          Authorization: `MediaBrowser Token="${server.AccessToken}"`,
        },
      }
    )
    if (!res.ok) return null
    return (await res.json()) as JellyfinItem
  } catch (err) {
    logger.error('jellyfin fetchItem', err)
    return null
  }
}

async function main() {
  // ドメイン不定のため matches は /web/ パスで広く拾い、
  // Jellyfin のログイン情報がある場合のみ有効化する
  if (!getServer()) return
  if (!(await checkVodEnable(vod))) return

  logger.log('vod', vod)

  const patcher = new NCOPatcher(vod, {
    getInfo: async (nco) => {
      const item = await fetchItem()

      const duration =
        (item?.RunTimeTicks ? item.RunTimeTicks / 10_000_000 : 0) ||
        nco.video.duration ||
        0

      if (!item?.Name) {
        // API が使えない場合は OSD のタイトル表示にフォールバック
        const osdTitle =
          document.body.querySelector<HTMLElement>('.osdTitle')?.textContent
        return osdTitle ? { input: osdTitle, duration } : null
      }

      let input: string
      if (item.SeriesName) {
        const season =
          item.ParentIndexNumber && 1 < item.ParentIndexNumber
            ? ` 第${item.ParentIndexNumber}期`
            : ''
        const episode = item.IndexNumber ? ` 第${item.IndexNumber}話` : ''
        input = `${item.SeriesName}${season}${episode} ${item.Name}`
      } else {
        input = item.Name
      }

      logger.log('jellyfin item', item)
      logger.log('input', input)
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
  const obs = new MutationObserver(async () => {
    obs.disconnect()

    if (patcher.nco) {
      if (!patcher.nco.video.isConnected) {
        await patcher.dispose()
      }
    } else if (location.hash.startsWith('#/video')) {
      const video = document.body.querySelector<HTMLVideoElement>(
        '.videoPlayerContainer video, video.htmlvideoplayer'
      )

      if (video) {
        await patcher.setVideo(video)
      }
    }

    obs.observe(document.body, obs_config)
  })

  obs.observe(document.body, obs_config)
}
