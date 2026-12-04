// Copied unchanged to a native component. Webpack must never rewrite this scope.
var manifest = require('./manifest.js')
var loaders = require('./packages.js')
var showroomManifest = require('./showroom-manifest.js')
var showroomLoaders = require('./showroom-packages.js')
var loadedPackages = Object.create(null)
var pendingPackages = Object.create(null)
function assetError(code) { var error = new Error('车辆图片暂时无法读取'); error.code = code; return error }
function loadPackage(name) {
  if (loadedPackages[name]) return Promise.resolve()
  var previous = pendingPackages[name]
  if (previous) {
    if (Date.now() >= previous.expiresAt) previous.expire()
    else return previous.promise
  }
  var loader = loaders[name] || showroomLoaders[name]
  if (!loader) return Promise.reject(assetError('invalid_plan'))
  var record = { expiresAt: Date.now() + 20000, timer: null, expire: null, promise: null }
  var promise = new Promise(function (resolve, reject) {
    record.expire = function () {
      if (pendingPackages[name] === record) delete pendingPackages[name]
      clearTimeout(record.timer)
      reject(assetError('load_failed'))
    }
    record.timer = setTimeout(record.expire, 20000)
    Promise.resolve().then(function () { return loader() }).then(function (ready) {
      if (pendingPackages[name] !== record) { reject(assetError('stale_request')); return }
      if (!ready || ready.packageName !== name) { reject(assetError('load_failed')); return }
      loadedPackages[name] = true
      resolve()
    }, reject)
  })
  record.promise = promise
  pendingPackages[name] = record
  var cleanup = function () {
    clearTimeout(record.timer)
    if (pendingPackages[name] === record) delete pendingPackages[name]
  }
  promise.then(cleanup, cleanup)
  return promise
}
Component({
  options: { styleIsolation: 'isolated' },
  data: { src: '', assetKey: '', generation: 0 },
  lifetimes: {
    created: function () { this._sequence = 0; this._attached = false; this._pending = null },
    attached: function () { this._attached = true },
    detached: function () { this._attached = false; this.clearAsset() }
  },
  methods: {
    clearAsset: function (key) {
      if (key && key !== this.data.assetKey) return
      this._sequence += 1
      var pending = this._pending
      this._pending = null
      if (pending) { clearTimeout(pending.timer); clearTimeout(pending.phaseTimer); pending.reject(assetError('stale_request')) }
      this.setData({ src: '', assetKey: '', generation: this._sequence })
    },
    ensureAsset: function (key, requestedMode) {
      var component = this
      if (!component._attached) return Promise.reject(assetError('loader_unavailable'))
      var original = Object.prototype.hasOwnProperty.call(manifest, key) ? manifest[key] : null
      var showroomKey = key.split('_')[0]
      var showroom = Object.prototype.hasOwnProperty.call(showroomManifest, showroomKey) ? showroomManifest[showroomKey] : null
      var reference = showroom && showroom.referencePath ? { assetPath: showroom.referencePath, packageName: showroom.packageName } : null
      var mode = requestedMode === 'reference' || requestedMode === 'original' ? requestedMode : 'showroom'
      var choices = mode === 'original' ? [original] : mode === 'reference' ? [reference, original] : [showroom, reference, original]
      choices = choices.filter(function (item) { return !!item })
      var entry = choices.shift()
      if (!entry) return Promise.reject(assetError('invalid_plan'))
      if (component._pending && component._pending.key === key && component._pending.mode === mode) return component._pending.promise
      if (component.data.assetKey === key && component.data.src && component._lastLoaded === key && component._lastMode === mode) return Promise.resolve(component.data.src)
      component.clearAsset()
      var generation = component._sequence
      component.setData({ assetKey: key, generation: generation })
      var resolve, reject
      var promise = new Promise(function (yes, no) { resolve = yes; reject = no })
      component._pending = { key: key, generation: generation, promise: promise, resolve: resolve, reject: reject, original: original, mode: mode, remaining: choices, current: entry,
        timer: setTimeout(function () { component._fail(generation, 'load_failed') }, 65000) }
      component._loadEntry(generation, entry)
      return promise
    },
    _loadEntry: function (generation, entry) {
      var component = this
      var pending = component._pending
      clearTimeout(pending.phaseTimer)
      pending.phaseTimer = setTimeout(function () { component._tryOriginal(generation) }, 20000)
      loadPackage(entry.packageName).then(function () {
        var pending = component._pending
        if (!pending || !component._attached || component._sequence !== generation || pending.current !== entry) return
        component.setData({ src: entry.assetPath })
      }, function () {
        if (component._pending && component._pending.current === entry) component._tryOriginal(generation)
      })
    },
    _tryOriginal: function (generation) {
      var pending = this._pending
      if (!pending || pending.generation !== generation || this._sequence !== generation) return
      var next = pending.remaining.shift()
      if (next) {
        pending.current = next
        this.setData({ src: '' })
        this._loadEntry(generation, next)
      } else this._fail(generation, 'load_failed')
    },
    _fail: function (generation, code) {
      var pending = this._pending
      if (!pending || pending.generation !== generation || this._sequence !== generation) return
      clearTimeout(pending.timer); clearTimeout(pending.phaseTimer); this._pending = null
      this.setData({ src: '' }); pending.reject(assetError(code))
      this.triggerEvent('error', { assetKey: pending.key, code: code })
    },
    _onImageLoad: function (event) {
      var pending = this._pending, dataset = event.currentTarget.dataset
      if (!pending || !this._attached || Number(dataset.generation) !== pending.generation || dataset.assetKey !== pending.key || dataset.src !== pending.current.assetPath || this._sequence !== pending.generation) return
      var showroom = pending.current !== pending.original
      if ((showroom && (event.detail.width !== 900 || event.detail.height !== 600)) ||
          (!showroom && (event.detail.width !== 720 || event.detail.height !== 405))) { this._tryOriginal(pending.generation); return }
      clearTimeout(pending.timer); clearTimeout(pending.phaseTimer); this._pending = null; this._lastLoaded = pending.key; this._lastMode = pending.mode
      pending.resolve(this.data.src)
      this.triggerEvent('load', { assetKey: pending.key, src: this.data.src, width: event.detail.width, height: event.detail.height })
    },
    _onImageError: function (event) {
      var pending = this._pending, dataset = event.currentTarget.dataset
      if (pending && Number(dataset.generation) === pending.generation && dataset.assetKey === pending.key && dataset.src === pending.current.assetPath) this._tryOriginal(pending.generation)
    }
  }
})
