/* global Zotero, Services, vocabLog */
/**
 * vocab.js —— 插件命名空间与生命周期入口
 * 由 bootstrap.js 通过 loadSubScript 载入，随后按顺序加载各功能模块。
 *
 * 设计原则：任何一个模块 / 子系统失败都不得牵连其他部分。
 * 例如数据层（Store）挂掉时，阅读器划词与主窗口菜单仍应可用。
 */

// 引用 bootstrap.js 中定义的日志函数；这里刻意用 const 而非 function 声明，
// 避免函数提升覆盖 bootstrap 作用域里已有的同名函数。
const LOG = typeof vocabLog === "function" ? vocabLog : function () {};

if (typeof Zotero.Vocab === "undefined") {
	Zotero.Vocab = {
		id: null,
		version: null,
		rootURI: null,
		strings: null,
		_ready: { Store: false, UI: false, Capture: false },
		_loaded: [],
		_failed: [],

		MODULES: ["store.js", "sync.js", "translate.js", "exporter.js", "capture.js", "ui.js", "window.js"],

		async init(opts) {
			this.id = opts.id;
			this.version = opts.version;
			this.rootURI = opts.rootURI;

			// 1) 载入模块：逐个加载，单个失败只记录不中断
			for (const file of this.MODULES) {
				try {
					Services.scriptloader.loadSubScript(
						this.rootURI + "chrome/content/scripts/" + file
					);
					this._loaded.push(file);
					LOG("module OK: " + file);
				} catch (e) {
					this._failed.push(file);
					LOG("module FAIL: " + file + " -> " + (e && e.message) + "\n" + (e && e.stack));
				}
			}
			LOG(
				"modules loaded=" + this._loaded.join(",") + " failed=" + (this._failed.join(",") || "none")
			);

			// 2) 本地化字符串（可选，缺失时 getString 回退为 name 本身）
			try {
				this.strings = Services.strings.createBundle(
					"chrome://vocab/locale/vocab.properties"
				);
				LOG("string bundle OK");
			} catch (e) {
				this.strings = null;
				LOG("string bundle FAIL: " + (e && e.message));
			}

			// 3) 子系统初始化：彼此独立，顺序为 数据层 → 界面 → 采集
			const steps = [
				["Store", () => Zotero.Vocab.Store.init()],
				["Sync", () => Zotero.Vocab.Sync.init()],
				["UI", () => Zotero.Vocab.UI.init()],
				["Capture", () => Zotero.Vocab.Capture.init()]
			];
			for (const [name, fn] of steps) {
				if (!Zotero.Vocab[name]) {
					LOG("subsystem " + name + " MISSING (module not loaded), skipped");
					continue;
				}
				try {
					await fn();
					this._ready[name] = true;
					LOG("subsystem OK: " + name);
				} catch (e) {
					LOG(
						"subsystem FAIL: " + name + " -> " + (e && e.message) + "\n" + (e && e.stack)
					);
				}
			}

			LOG(
				"ready: Store=" + this._ready.Store + " UI=" + this._ready.UI + " Capture=" + this._ready.Capture
			);
		},

		async uninit() {
			const order = [
				["Sync", () => Zotero.Vocab.Sync && Zotero.Vocab.Sync.uninit()],
				["Capture", () => Zotero.Vocab.Capture && Zotero.Vocab.Capture.uninit()],
				["Window", () => Zotero.Vocab.Window && Zotero.Vocab.Window.uninit()],
				["UI", () => Zotero.Vocab.UI && Zotero.Vocab.UI.uninit()],
				["Store", () => Zotero.Vocab.Store && Zotero.Vocab.Store.flush()]
			];
			for (const [name, fn] of order) {
				try {
					await fn();
				} catch (e) {
					LOG("uninit " + name + " FAIL: " + (e && e.message));
				}
			}
		},

		/** 读取本地化字符串，缺失时返回 name 本身 */
		getString(name, ...args) {
			if (!this.strings) return name;
			try {
				let s = this.strings.GetStringFromName(name);
				args.forEach((a, i) => {
					s = s.replace("%" + (i + 1) + "$S", a).replace("%S", a);
				});
				return s;
			} catch (e) {
				return name;
			}
		},

		/** 跨作用域日志：窗口 / 设置面板里的脚本也用它写 startup.log */
		log: LOG,

		/** chrome:// 资源地址 */
		url(path) {
			return this.rootURI + path;
		}
	};
}
