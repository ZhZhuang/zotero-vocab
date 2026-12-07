/* global Zotero, Services, Components, APP_SHUTDOWN */
// 注意：本文件刻意不使用 "use strict"——下面的 ensureFileGlobals() 需要为当前
// 全局作用域补建 IOUtils / PathUtils 变量，严格模式下给未声明变量赋值会抛 ReferenceError。

var chromeHandles = [];
var vocabInstalled = false;

/**
 * 诊断日志路径。
 * 插件在 startup 阶段抛错时 Zotero 界面往往毫无反应（插件显示"已启用"但功能全无），
 * 因此这里用最底层的 nsIFile 写日志——不依赖 IOUtils / Zotero.File 等可能缺失的 API。
 */
var LOG_PATH = "C:\\Users\\Explorer\\Desktop\\word-collect\\startup.log";

function install(data, reason) {}

/**
 * 追加写日志。任何一步失败都静默吞掉，绝不能让日志逻辑本身拖垮启动。
 */
function writeLog(text) {
	try {
		var Ci = Components.interfaces;
		var file = Components.classes["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
		file.initWithPath(LOG_PATH);
		if (!file.exists()) {
			file.create(Ci.nsIFile.NORMAL_FILE_TYPE, parseInt("0666", 8));
		}
		var fos = Components.classes["@mozilla.org/network/file-output-stream;1"].createInstance(
			Ci.nsIFileOutputStream
		);
		// PR_WRONLY | PR_CREATE_FILE | PR_APPEND
		fos.init(file, 0x02 | 0x08 | 0x10, parseInt("0666", 8), 0);
		// 注意：nsIOutputStream.write() 的 IDL 签名是 (string, count)，
		// 直接传 Uint8Array 会被 toString() 成 "10,61,61,…"，必须转成二进制字符串。
		var bytes = new TextEncoder().encode(String(text));
		var bin = "";
		for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
		fos.write(bin, bin.length);
		fos.close();
	} catch (e) {}
}

/** 供插件内部各模块调用（与 bootstrap 共享同一全局作用域） */
function vocabLog(msg) {
	writeLog("   " + String(msg) + "\n");
	try {
		Zotero.debug("[vocab] " + msg);
	} catch (e) {}
}

function globalsReport() {
	var parts = [
		"Zotero=" + typeof Zotero,
		"Services=" + typeof Services,
		"Components=" + typeof Components,
		"Cc=" + typeof Cc,
		"Ci=" + typeof Ci,
		"Cu=" + typeof Cu,
		"ChromeUtils=" + typeof ChromeUtils,
		"IOUtils=" + typeof IOUtils,
		"PathUtils=" + typeof PathUtils,
		"TextEncoder=" + typeof TextEncoder,
		"APP_SHUTDOWN=" + typeof APP_SHUTDOWN
	];
	vocabLog("globals: " + parts.join(", "));
}

function apiReport() {
	var checks = [
		["Zotero.initializationPromise", function () { return typeof Zotero.initializationPromise; }],
		["Zotero.Reader", function () { return typeof Zotero.Reader; }],
		["Zotero.Reader.registerEventListener", function () { return typeof Zotero.Reader.registerEventListener; }],
		["Zotero.Reader._readers", function () { return typeof Zotero.Reader._readers; }],
		["Zotero.PreferencePanes", function () { return typeof Zotero.PreferencePanes; }],
		["Zotero.PreferencePanes.register", function () { return typeof Zotero.PreferencePanes.register; }],
		["Zotero.ProgressWindow", function () { return typeof Zotero.ProgressWindow; }],
		["Zotero.File", function () { return typeof Zotero.File; }],
		["Zotero.debug", function () { return typeof Zotero.debug; }],
		["Zotero.logError", function () { return typeof Zotero.logError; }],
		["Zotero.getMainWindow", function () { return typeof Zotero.getMainWindow; }]
	];
	for (var i = 0; i < checks.length; i++) {
		try {
			vocabLog("api " + checks[i][0] + " -> " + checks[i][1]());
		} catch (e) {
			vocabLog("api " + checks[i][0] + " -> THROWS " + (e && e.message));
		}
	}
}

/** 用 Zotero 官方文件 API 模拟 IOUtils 的接口子集（store.js / exporter.js 只用到这些） */
function makeIOShim() {
	var Ci = Components.interfaces;
	var Cc = Components.classes;
	function toFile(p) {
		if (p && typeof p === "object") return p;
		if (typeof Zotero.File === "object" && typeof Zotero.File.pathToFile === "function") {
			return Zotero.File.pathToFile(p);
		}
		var f = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
		f.initWithPath(p);
		return f;
	}
	return {
		exists: async function (p) {
			try {
				return toFile(p).exists();
			} catch (e) {
				return false;
			}
		},
		makeDirectory: async function (p) {
			var f = toFile(p);
			if (!f.exists()) f.create(Ci.nsIFile.DIRECTORY_TYPE, parseInt("0755", 8));
		},
		read: async function (p) {
			return await Zotero.File.getContentsAsync(toFile(p));
		},
		write: async function (p, text) {
			await Zotero.File.putContentsAsync(toFile(p), text);
		},
		remove: async function (p) {
			var f = toFile(p);
			if (f.exists()) f.remove(false);
		},
		getChildren: async function (p) {
			var f = toFile(p);
			if (!f.exists() || !f.isDirectory()) return [];
			var en = f.directoryEntries;
			var list = [];
			while (en.hasMoreElements()) {
				list.push(en.getNext().QueryInterface(Ci.nsIFile).path);
			}
			return list;
		},
		stat: async function (p) {
			var f = toFile(p);
			return {
				path: f.path,
				lastModified: f.lastModifiedTime,
				type: f.isDirectory() ? "directory" : "regular"
			};
		}
	};
}

/** 把 IOUtils / PathUtils 补进全局——某些作用域下它们不是自动可见的 */
function ensureFileGlobals() {
	if (typeof IOUtils === "undefined") {
		try {
			IOUtils = ChromeUtils.importESM("resource://gre/modules/IOUtils.sys.mjs").IOUtils;
			vocabLog("IOUtils imported via importESM -> " + typeof IOUtils);
		} catch (e) {
			vocabLog("IOUtils importESM FAILED: " + (e && e.message));
			try {
				IOUtils = Cu.import("resource://gre/modules/IOUtils.jsm").IOUtils;
				vocabLog("IOUtils imported via Cu.import -> " + typeof IOUtils);
			} catch (e2) {
				vocabLog("IOUtils Cu.import FAILED: " + (e2 && e2.message));
			}
		}
	}
	// 仍然拿不到就用 Zotero 自己的文件 API 顶上，保证数据层可用
	if (typeof IOUtils === "undefined" || !IOUtils) {
		try {
			IOUtils = makeIOShim();
			vocabLog("IOUtils shim in use (Zotero.File based)");
		} catch (e) {
			vocabLog("IOUtils shim FAILED: " + (e && e.message));
		}
	}
	if (typeof PathUtils === "undefined") {
		try {
			PathUtils = ChromeUtils.importESM("resource://gre/modules/PathUtils.sys.mjs").PathUtils;
			vocabLog("PathUtils imported -> " + typeof PathUtils);
		} catch (e) {
			vocabLog("PathUtils import FAILED: " + (e && e.message));
		}
	}
}

async function startup(params, reason) {
	var id = params.id;
	var version = params.version;
	var rootURI = params.rootURI || (params.resourceURI && params.resourceURI.spec);

	writeLog(
		"\n===== startup " + new Date().toISOString() + " v" + version + " reason=" + reason + " =====\n"
	);
	vocabLog("id=" + id);
	vocabLog("rootURI=" + rootURI);

	try {
		globalsReport();
	} catch (e) {}

	try {
		if (!rootURI) throw new Error("rootURI is empty");
		await Zotero.initializationPromise;
		vocabLog("Zotero initialized. appVersion=" + (Zotero.version || "?"));
	} catch (e) {
		vocabLog("FATAL before load: " + (e && e.message) + "\n" + (e && e.stack));
		writeLog("===== startup aborted =====\n");
		return;
	}

	try {
		apiReport();
	} catch (e) {}

	// ---------- chrome 注册 ----------
	// 与本机正常工作的插件（pdf2zh / ZoteroPDFTranslate）保持一致的绝对 URI 写法。
	try {
		ensureFileGlobals();
	} catch (e) {}

	var Ci2 = Components.interfaces;
	var base = rootURI.endsWith("/") ? rootURI : rootURI + "/";

	function describeError(e) {
		try {
			return (
				"[name=" + e.name + "]" +
				" [result=0x" + (e.result ? Number(e.result).toString(16) : "?") + "]" +
				" " + (e.message || String(e))
			);
		} catch (x) {
			return String(e);
		}
	}

	/**
	 * chrome 注册。Firefox 会一次性注册整组条目，任何一条有问题就整组失败，
	 * 所以这里先整体尝试，失败后再逐条注册，确保至少 content 能落地——
	 * content 决定了 chrome://vocab/content/*.xhtml 能否打开（窗口空白的直接原因）。
	 */
	function registerChromes() {
		var entries = [
			["content", "vocab", base + "chrome/content/"],
			["locale", "vocab", "zh-CN", base + "chrome/locale/zh-CN/"],
			["locale", "vocab", "en-US", base + "chrome/locale/en-US/"]
		];
		var aom;
		try {
			aom = Components.classes["@mozilla.org/addons/addon-manager-startup;1"].getService(
				Ci2.amIAddonManagerStartup
			);
		} catch (e) {
			vocabLog("amIAddonManagerStartup unavailable: " + describeError(e));
			return;
		}
		var manifestURI;
		try {
			manifestURI = Services.io.newURI(base + "manifest.json");
		} catch (e) {
			vocabLog("manifestURI invalid: " + describeError(e));
			return;
		}

		try {
			chromeHandles.push(aom.registerChrome(manifestURI, entries));
			vocabLog("registerChrome OK (all " + entries.length + " entries)");
			return;
		} catch (e) {
			vocabLog("registerChrome(all) FAILED: " + describeError(e));
		}

		for (var i = 0; i < entries.length; i++) {
			try {
				chromeHandles.push(aom.registerChrome(manifestURI, [entries[i]]));
				vocabLog("registerChrome OK [" + entries[i].join(" ") + "]");
			} catch (e2) {
				vocabLog("registerChrome FAIL [" + entries[i].join(" ") + "]: " + describeError(e2));
			}
		}
		// 最后再试一次相对路径写法（Zotero 官方 make-it-red 示例的形式）
		if (!chromeHandles.length) {
			try {
				chromeHandles.push(
					aom.registerChrome(manifestURI, [["content", "vocab", "chrome/content/"]])
				);
				vocabLog("registerChrome OK (relative path fallback)");
			} catch (e3) {
				vocabLog("registerChrome relative fallback FAILED: " + describeError(e3));
			}
		}
	}

	registerChromes();

	// ---------- 载入主模块 ----------
	try {
		Services.scriptloader.loadSubScript(base + "chrome/content/scripts/vocab.js");
		vocabLog("vocab.js loaded; Zotero.Vocab=" + typeof Zotero.Vocab);
	} catch (e) {
		vocabLog("FATAL loadSubScript vocab.js: " + (e && e.message) + "\n" + (e && e.stack));
		writeLog("===== startup aborted =====\n");
		return;
	}

	try {
		await Zotero.Vocab.init({ id, version, rootURI: base });
		vocabInstalled = true;
		vocabLog("Vocab.init DONE");
	} catch (e) {
		vocabLog("Vocab.init FAILED: " + (e && e.message) + "\n" + (e && e.stack));
	}

	// ---------- 启动提示：让用户能立刻确认插件是否真的活了 ----------
	try {
		var showNotice = true;
		try {
			showNotice = Zotero.Prefs.get("extensions.zotero.vocab.startupNotice", true);
		} catch (e) {}
		vocabLog("startupNotice=" + showNotice + " (关闭：首选项编辑器 extensions.zotero.vocab.startupNotice = false)");
		if (showNotice) {
			var pw = new Zotero.ProgressWindow();
			pw.changeHeadline("生词本 v" + version + " 已启用");
			if (typeof pw.addDescription === "function") {
				pw.addDescription("工具 ▸ 生词本… ；阅读器内划选可一键收藏");
			}
			pw.show();
			if (typeof pw.startCloseTimer === "function") pw.startCloseTimer(5000);
		}
	} catch (e) {
		vocabLog("startup notice failed: " + (e && e.message));
	}

	writeLog("===== startup finished, installed=" + vocabInstalled + " =====\n");
}

async function shutdown(params, reason) {
	writeLog("\n===== shutdown reason=" + reason + " =====\n");
	if (reason === APP_SHUTDOWN) return;
	if (vocabInstalled) {
		try {
			await Zotero.Vocab.uninit();
			vocabLog("uninit OK");
		} catch (e) {
			vocabLog("uninit FAILED: " + (e && e.message) + "\n" + (e && e.stack));
		}
		vocabInstalled = false;
	}
	for (var i = 0; i < chromeHandles.length; i++) {
		try {
			chromeHandles[i].destruct();
		} catch (e) {}
	}
	chromeHandles = [];
	Services.obs.notifyObservers(null, "startupcache-invalidate", null);
	try {
		delete Zotero.Vocab;
	} catch (e) {}
}

function uninstall(data, reason) {}

/**
 * 主窗口钩子（Zotero 8+ 推荐做法）
 */
function onMainWindowLoad(params) {
	var window = params.window;
	if (vocabInstalled && Zotero.Vocab && Zotero.Vocab.UI) {
		try {
			Zotero.Vocab.UI.addMenu(window);
			vocabLog("onMainWindowLoad: menu added");
		} catch (e) {
			vocabLog("onMainWindowLoad FAILED: " + (e && e.message));
		}
	}
}

function onMainWindowUnload(params) {
	var window = params.window;
	if (vocabInstalled && Zotero.Vocab && Zotero.Vocab.UI) {
		try {
			Zotero.Vocab.UI.removeMenu(window);
		} catch (e) {}
	}
}
