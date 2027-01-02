/**
 * Native video PiP cannot display sibling DOM canvases. Composite only while
 * requested, into a silent, local MediaStream video; Jellyfin owns playback,
 * audio, seeking, session reporting and the original video at all times.
 */
interface PiPRenderer {
  video: HTMLVideoElement
  canvas: HTMLCanvasElement
  renderForPiP(): void
}

export class JellyfinCommentPiP {
  readonly #renderer: PiPRenderer
  readonly #source: HTMLVideoElement
  readonly #button: HTMLButtonElement
  #helper: HTMLVideoElement | null = null
  #stream: MediaStream | null = null
  #timer: ReturnType<typeof setInterval> | null = null
  #frameCallback: number | null = null
  #generation = 0
  #opening = false
  #disposed = false
  #lastDraw = 0
  #errorTimer: ReturnType<typeof setTimeout> | null = null
  #fallback: HTMLElement | null = null
  #errorNote: HTMLElement | null = null

  constructor(renderer: PiPRenderer) {
    this.#renderer = renderer
    this.#source = renderer.video
    this.#button = document.createElement('button')
    this.#button.type = 'button'
    this.#button.className = 'nco-jellyfin-pip'
    this.#button.title = 'コメント付き PiP'
    this.#button.setAttribute('aria-label', this.#button.title)
    this.#button.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2.5" y="4.5" width="19" height="15" rx="2"/><rect x="10" y="11" width="9" height="6" rx="1" fill="currentColor" stroke="none"/><path d="M5 8h9 M5 11h3"/></svg>'
    this.#button.addEventListener('click', this.#toggle)
    this.#source.addEventListener('enterpictureinpicture', this.#onNativePiP)
    this.#source.addEventListener('ended', this.#end)
    this.mountControls()
  }

  /** The OSD is recreated by Jellyfin, so reattach without duplicating it. */
  mountControls() {
    if (this.#disposed || !document.pictureInPictureEnabled ||
        typeof HTMLCanvasElement.prototype.captureStream !== 'function' ||
        typeof HTMLVideoElement.prototype.requestPictureInPicture !== 'function') return
    const player = this.#source.closest('.videoPlayerContainer') ?? this.#source.parentElement
    // Prefer the native control row. Otherwise expose an icon only with the OSD.
    const native = document.querySelector<HTMLElement>('.btnPip, .btnPictureInPicture, .btnFullscreen')
    const controls = native?.parentElement ??
      document.querySelector<HTMLElement>('.videoOsdBottom .buttons, .videoOsdBottom .osdButtons')
    if (controls) {
      this.#fallback?.remove()
      this.#fallback = null
      if (this.#button.parentElement !== controls) controls.append(this.#button)
    } else if (player && !this.#button.isConnected) {
      this.#fallback = document.createElement('div')
      this.#fallback.className = 'nco-jellyfin-pip-fallback'
      this.#fallback.append(this.#button)
      player.append(this.#fallback)
    }
  }

  #toggle = (event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    if (this.#helper && document.pictureInPictureElement === this.#helper) {
      void document.exitPictureInPicture().catch(() => this.#end())
    } else {
      void this.#open(true)
    }
  }

  // Native/browser PiP may enter without our button. Standard PiP permits
  // switching elements while the document already has a PiP element.
  #onNativePiP = () => { void this.#open(false) }

  #showError(message: string) {
    this.#button.title = message
    this.#button.setAttribute('aria-label', message)
    this.#errorNote?.remove()
    const note = document.createElement('div')
    this.#errorNote = note
    note.className = 'nco-jellyfin-pip-error'
    note.textContent = message
    const player = this.#source.closest('.videoPlayerContainer') ?? this.#source.parentElement
    player?.append(note)
    if (this.#errorTimer !== null) clearTimeout(this.#errorTimer)
    this.#errorTimer = setTimeout(() => {
      note.remove()
      this.#errorNote = null
      this.#button.title = 'コメント付き PiP'
      this.#button.setAttribute('aria-label', this.#button.title)
      this.#errorTimer = null
    }, 2500)
  }

  async #open(explicit: boolean) {
    if (this.#disposed || this.#opening || this.#helper ||
        !document.pictureInPictureEnabled) return
    this.#opening = true
    const generation = ++this.#generation
    try {
      if (this.#source.readyState < HTMLMediaElement.HAVE_CURRENT_DATA)
        throw new Error('video not ready')

      const output = document.createElement('canvas')
      const cw = this.#renderer.canvas.width || 1920
      const ch = this.#renderer.canvas.height || 1080
      // 720p maximum: mobile PiP is small and full-HD compositing wastes power.
      const scale = Math.min(1280 / cw, 720 / ch, 1)
      output.width = Math.max(2, Math.round(cw * scale / 2) * 2)
      output.height = Math.max(2, Math.round(ch * scale / 2) * 2)
      const ctx = output.getContext('2d', { alpha: false })
      if (!ctx) throw new Error('no canvas context')
      const fit = (w: number, h: number) => {
        const f = Math.min(output.width / w, output.height / h)
        return [(output.width - w * f) / 2, (output.height - h * f) / 2, w * f, h * f] as const
      }
      const draw = (force = false) => {
        if (!this.#source.isConnected) { this.#end(); return }
        if (this.#source.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return
        const now = performance.now()
        if (!force && now - this.#lastDraw < 30) return
        this.#lastDraw = now
        ctx.globalAlpha = 1
        ctx.fillStyle = '#000'
        ctx.fillRect(0, 0, output.width, output.height)
        const { videoWidth, videoHeight } = this.#source
        if (videoWidth && videoHeight) ctx.drawImage(this.#source, ...fit(videoWidth, videoHeight))
        // Force synchronous redraw, needed for WebGL canvases whose drawing
        // buffer is invalidated after presentation. Always use the latest canvas
        // because comment reload/resize can replace it.
        this.#renderer.renderForPiP()
        const overlay = this.#renderer.canvas
        ctx.globalAlpha = Number(overlay.style.opacity || 1)
        ctx.drawImage(overlay, ...fit(overlay.width, overlay.height))
        ctx.globalAlpha = 1
      }
      draw(true)
      this.#stream = output.captureStream(30)
      const helper = document.createElement('video')
      this.#helper = helper
      helper.className = 'nco-jellyfin-pip-video'
      helper.muted = true
      helper.playsInline = true
      helper.setAttribute('aria-hidden', 'true')
      helper.srcObject = this.#stream
      helper.addEventListener('leavepictureinpicture', this.#end)
      document.body.append(helper)
      // The timer covers paused/seeking cases; frame callbacks improve cadence
      // where the browser continues delivering decoded frames in PiP.
      const tick = () => {
        try { draw() } catch { this.#end() }
      }
      this.#timer = setInterval(tick, 33)
      const onFrame = () => {
        if (this.#helper !== helper) return
        tick()
        if (this.#helper === helper)
          this.#frameCallback = this.#source.requestVideoFrameCallback(onFrame)
      }
      if (typeof this.#source.requestVideoFrameCallback === 'function')
        this.#frameCallback = this.#source.requestVideoFrameCallback(onFrame)
      await Promise.race([
        helper.play(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('PiP preparation timed out')), 1500)),
      ])
      if (this.#generation !== generation || this.#disposed) return
      // If the native PiP was closed while preparing, don't reopen it.
      if (!explicit && document.pictureInPictureElement !== this.#source) {
        this.#end()
        return
      }
      await helper.requestPictureInPicture()
      if (this.#generation !== generation || this.#disposed) {
        if (document.pictureInPictureElement === helper)
          void document.exitPictureInPicture().catch(() => {})
        return
      }
      this.#button.setAttribute('aria-pressed', 'true')
    } catch (err) {
      if (this.#generation !== generation) return
      console.warn('NCOverlay Jellyfin comment PiP:', err)
      this.#end()
      if (explicit) this.#showError('コメント付きPiPを開始できませんでした')
    } finally {
      if (this.#generation === generation) this.#opening = false
    }
  }

  #end = () => {
    ++this.#generation
    this.#opening = false
    if (this.#timer !== null) clearInterval(this.#timer)
    this.#timer = null
    if (this.#frameCallback !== null) this.#source.cancelVideoFrameCallback(this.#frameCallback)
    this.#frameCallback = null
    const helper = this.#helper
    this.#helper = null
    if (helper) {
      helper.removeEventListener('leavepictureinpicture', this.#end)
      if (document.pictureInPictureElement === helper)
        void document.exitPictureInPicture().catch(() => {})
      helper.pause()
      helper.srcObject = null
      helper.remove()
    }
    this.#stream?.getTracks().forEach(track => track.stop())
    this.#stream = null
    this.#button.setAttribute('aria-pressed', 'false')
  }

  dispose() {
    this.#disposed = true
    this.#source.removeEventListener('enterpictureinpicture', this.#onNativePiP)
    this.#source.removeEventListener('ended', this.#end)
    this.#button.removeEventListener('click', this.#toggle)
    this.#button.remove()
    this.#fallback?.remove()
    this.#errorNote?.remove()
    if (this.#errorTimer !== null) clearTimeout(this.#errorTimer)
    this.#end()
  }
}
