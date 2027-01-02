import type * as ThreadsV1 from '@midra/nco-utils/types/api/niconico/threads/v1'
import type { BaseOptions } from '@xpadev-net/niconicomments'
import type { SettingItems } from '@/types/storage'
import type { NCOPatcherFunctions } from './patcher'

import NiconiComments from '@xpadev-net/niconicomments'

import { logger } from '@/utils/logger'
import { getObjectFitRect } from '@/utils/dom/getObjectFitRect'
import { sendExtensionMessage } from '@/messaging/extension'

interface NiconiCommentsOptions
  extends Partial<Omit<BaseOptions, 'mode' | 'format'>> {}

/**
 * NCOverlayの描画担当
 */
export class NCORenderer {
  #video: HTMLVideoElement
  #canvas: HTMLCanvasElement
  #canvasResizeObserver: ResizeObserver | null = null
  #canvasResizeTimer: ReturnType<typeof setTimeout> | null = null

  #niconicomments: NiconiComments | null = null
  #threads: ThreadsV1.Thread[] | null = null
  #options: NiconiCommentsOptions | null = null

  #offset: number = 0
  #startTimestamp: number = 0
  #startTime: number = 0
  #startTimeVpos: number = 0
  #playbackRate: number = 1

  #intervalMs: number = 1000 / 60
  #frameId: number = 0
  #lastFrameTime: number = 0

  getCurrentTime: () => number

  get video() {
    return this.#video
  }
  get canvas() {
    return this.#canvas
  }

  constructor(
    video: HTMLVideoElement,
    { getCurrentTime }: NCOPatcherFunctions = {}
  ) {
    this.#video = video
    this.#video.classList.add('NCOverlay-Video')

    this.#canvas = this.#createCanvas()

    this.getCurrentTime = getCurrentTime ?? (() => this.#video.currentTime)
  }

  #createCanvas(width = 1920) {
    const canvas = document.createElement('canvas')
    canvas.classList.add('NCOverlay-Canvas')
    canvas.width = width
    canvas.height = 1080

    return canvas
  }

  #replaceCanvas(canvas: HTMLCanvasElement) {
    if (this.#canvas.parentNode) {
      canvas.className = this.#canvas.className
      canvas.style.cssText = this.#canvas.style.cssText

      this.#canvas.replaceWith(canvas)
    }

    this.#canvas = canvas
  }

  /** Match wide player boxes at a fixed logical height, without stretching text.
   * The comment engine supports an extended horizontal viewport natively.
   * Only VOD integrations that opt in call this method.
   */
  observeCanvasSize() {
    const parent = this.#canvas.parentElement
    if (!parent || this.#canvasResizeObserver) return

    const resize = () => {
      const width = this.#getCanvasWidth()
      if (width === this.#canvas.width) return
      if (this.#threads) {
        this.reload()
      } else {
        this.#canvas.width = width
      }
    }

    this.#canvasResizeObserver = new ResizeObserver(() => {
      // Coalesce fullscreen/orientation transition frames.
      if (this.#canvasResizeTimer !== null) {
        clearTimeout(this.#canvasResizeTimer)
      }
      this.#canvasResizeTimer = setTimeout(() => {
        this.#canvasResizeTimer = null
        resize()
      }, 150)
    })
    this.#canvasResizeObserver.observe(parent)
    resize()
  }

  #getCanvasWidth() {
    if (!this.#canvasResizeObserver) return 1920
    const { width, height } = this.#canvas.getBoundingClientRect()
    if (width <= 0 || height <= 0) return this.#canvas.width
    // Preserve the original 16:9 stage on taller/narrower displays.
    // Cap extreme temporary/aspect ratios to avoid oversize GPU textures.
    return Math.min(4096, Math.max(1920, Math.round((1080 * width) / height)))
  }

  dispose() {
    this.#canvasResizeObserver?.disconnect()
    this.#canvasResizeObserver = null
    if (this.#canvasResizeTimer !== null) {
      clearTimeout(this.#canvasResizeTimer)
      this.#canvasResizeTimer = null
    }
    this.clear()

    this.#options = null

    this.#canvas.remove()

    this.#video.classList.remove('NCOverlay-Video')
  }

  clear() {
    this.stop()

    this.#niconicomments?.clear()
    this.#niconicomments?.destroy()
    this.#niconicomments = null
    this.#threads = null

    this.#offset = 0
    this.#startTimestamp = 0
    this.#startTime = 0
    this.#startTimeVpos = 0
    this.#playbackRate = 1

    document.body.classList.remove('NCOverlay-Capture')
  }

  /**
   * @description `reload()` 必須
   */
  setThreads(threads: ThreadsV1.Thread[] | null) {
    this.#threads = threads
  }

  /**
   * @description `reload()` 必須
   */
  setOptions(options: NiconiCommentsOptions | null) {
    this.#options = options
  }

  setOffset(offset: number) {
    if (this.#offset !== offset) {
      this.#offset = offset
      this.#startTimeVpos = Math.max((this.#startTime - this.#offset) * 100, 0)

      if (!this.#frameId) {
        this.render()
      }
    }
  }

  /**
   * @param fps 1以上 or 0 (無制限)
   */
  setFps(fps: number) {
    this.#intervalMs = 0 < fps ? 1000 / fps : 0
  }

  /**
   * @param opacity 0 ~ 1
   */
  setOpacity(opacity: number) {
    this.#canvas.style.opacity = opacity.toString()
  }

  updateTime() {
    this.#startTimestamp = performance.now()
    this.#startTime = this.getCurrentTime()
    this.#startTimeVpos = Math.max((this.#startTime - this.#offset) * 100, 0)
    this.#playbackRate = this.#video.playbackRate
  }

  reload() {
    this.#niconicomments?.clear()
    this.#niconicomments?.destroy()
    this.#niconicomments = null

    if (this.#threads) {
      this.#replaceCanvas(this.#createCanvas(this.#getCanvasWidth()))

      this.#niconicomments = new NiconiComments(this.#canvas, this.#threads, {
        mode: 'html5',
        format: 'v1',
        ...this.#options,
      })

      this.rerender()

      if (!this.#video.paused) {
        this.start()
      }
    }
  }

  render() {
    const vpos =
      this.#startTimeVpos +
      ((performance.now() - this.#startTimestamp) * this.#playbackRate) / 10

    this.#niconicomments?.drawCanvas(vpos)
  }

  /** Exact media timestamp and synchronous rendering for local PiP capture. */
  renderForPiP() {
    this.#niconicomments?.drawCanvas(Math.max((this.getCurrentTime() - this.#offset) * 100, 0), true)
  }

  rerender() {
    this.updateTime()
    this.render()
  }

  start() {
    this.#stopRequestAnimationFrame()

    this.updateTime()

    this.#startRequestAnimationFrame()
  }

  stop() {
    this.#stopRequestAnimationFrame()
  }

  #startRequestAnimationFrame() {
    this.#frameId = requestAnimationFrame(this.#animationFrameCallback)
  }

  #stopRequestAnimationFrame() {
    if (this.#frameId) {
      cancelAnimationFrame(this.#frameId)

      this.#frameId = 0
    }
  }

  #animationFrameCallback = (time: number) => {
    if (this.#intervalMs) {
      const delta = time - this.#lastFrameTime

      if (this.#intervalMs < delta) {
        this.#lastFrameTime = time - (delta % this.#intervalMs)

        this.render()
      }
    } else {
      this.render()
    }

    this.#startRequestAnimationFrame()
  }

  /**
   * スクリーンショット
   */
  async capture(format: SettingItems['capture:format']) {
    document.body.classList.add('NCOverlay-Capture')

    return new Promise<{
      format: 'jpeg' | 'png'
      data?: number[]
    }>((resolve) => {
      setTimeout(async () => {
        let data: number[] | undefined

        try {
          data = await sendExtensionMessage('bg:captureTab', {
            rect: getObjectFitRect(true, this.#canvas, this.#canvas.width, this.#canvas.height),
            scale: window.devicePixelRatio,
            format,
          })
        } catch (err) {
          logger.error('capture', err)
        }

        document.body.classList.remove('NCOverlay-Capture')

        resolve({ format, data })
      }, 100)
    })
  }
}
