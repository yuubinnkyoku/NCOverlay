import type { VodKey } from '@/types/constants'

export const MATCHES: Record<VodKey, string[]> = {
  dAnime: ['*://animestore.docomo.ne.jp/animestore/*'],
  abema: ['https://abema.tv/*'],
  bandaiChannel: ['https://www.b-ch.com/titles/*'],
  dmmTv: ['https://tv.dmm.com/*'],
  unext: ['https://video.unext.jp/*'],
  fod: ['https://fod.fujitv.co.jp/*'],
  primeVideo: ['https://www.amazon.co.jp/*'],
  netflix: ['https://www.netflix.com/*'],
  hulu: ['https://www.hulu.jp/*'],
  disneyPlus: ['https://www.disneyplus.com/*'],
  niconico: ['https://www.nicovideo.jp/watch/*'],
  nhkOne: ['https://www.web.nhk/*'],
  nhkOndemand: ['https://www.nhk-ondemand.jp/goods/*'],
  tver: ['https://tver.jp/*'],
  // Jellyfin は自宅サーバでドメイン不定のため /web/ パスで拾い、
  // content script 側でログイン情報の有無により判定する
  jellyfin: ['*://*/web/*', '*://*/*/web/*'],
  _local: [],
}
