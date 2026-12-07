/* global Zotero, Services, IOUtils */
/**
 * window.js —— 生词本主窗口
 *
 * 交互原则：收录在阅读器里一键完成（词汇 + 上下文句子），本窗口只负责
 * 「看」和「改」——尤其是改写释义。不在这里要求用户重复输入任何信息。
 */
var __vocabWindowModule = (function () {
	const XHTML = "http://www.w3.org/1999/xhtml";
	// 注意：本脚本在窗口作用域执行，bootstrap 里的 vocabLog 不可见，
	// 因此统一走 Zotero.Vocab.log（由 vocab.js 暴露，跨作用域可用）。
	const WLOG = (typeof Zotero !== "undefined" && Zotero.Vocab && Zotero.Vocab.log) || function () {};
	const S = () => Zotero.Vocab.Store;

	let doc = null;
	let win = null;
	const state = {
		view: "entries",
		q: "",
		sort: "updated",
		quiz: false,
		sourceFilter: null,
		revealed: new Set(),
		expandedSources: new Set()
	};
	let searchTimer = null;
	let unsub = null;

	/* ---------------- DOM 工具 ---------------- */
	function h(tag, attrs, children) {
		const el = doc.createElementNS(XHTML, tag);
		if (attrs) {
			for (const [k, v] of Object.entries(attrs)) {
				if (v === null || v === undefined || v === false) continue;
				if (k === "class") el.className = v;
				else if (k === "text") el.textContent = v;
				else if (k === "html") el.innerHTML = v;
				else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
				else el.setAttribute(k, v);
			}
		}
		for (const c of [].concat(children || [])) {
			if (c === null || c === undefined || c === false) continue;
			el.appendChild(typeof c === "string" ? doc.createTextNode(c) : c);
		}
		return el;
	}
	function $(id) {
		return doc.getElementById(id);
	}
	function clear(el) {
		while (el.firstChild) el.removeChild(el.firstChild);
		return el;
	}

	/* ---------------- 打开 / 关闭 ---------------- */
	function open() {
		const existing = Services.wm.getMostRecentWindow("vocab:main");
		if (existing) {
			existing.focus();
			return existing;
		}
		const parent = Zotero.getMainWindow();
		return parent.openDialog(
			"chrome://vocab/content/vocabWindow.xhtml",
			"vocab-main",
			"chrome,resizable,centerscreen,minimizable",
			{}
		);
	}

	function init() {
		try {
			win = Services.wm.getMostRecentWindow("vocab:main");
			doc = win.document;
			WLOG(
				"window init: url=" + (win.location && win.location.href) +
					" rootChildren=" + (doc.documentElement ? doc.documentElement.childNodes.length : "?")
			);
			try {
				const hp = S().health();
				WLOG(
					"store: ready=" + hp.ready + " diskOK=" + hp.diskOK + " dir=" + hp.dir +
						" entries=" + S().entries().length
				);
			} catch (e) {
				WLOG("store probe failed: " + e);
			}
			warnIfStoreUnhealthy();
			unsub = S().onChange(() => render());
			bind();
			applyFontSize(S().getPref("fontSize", "int") || 15);
			render();
			$("vocab-datapath").value = "数据：" + S().baseDir();
			WLOG("window init DONE");
		} catch (e) {
			WLOG("window init FAILED: " + e + "\n" + (e && e.stack));
			try {
				Zotero.logError(e);
			} catch (e2) {}
			showFatal(e);
		}
	}

	/** 数据层不可用时在窗口内提示，避免用户面对一片空白 */
	function warnIfStoreUnhealthy() {
		try {
			const health = S().health ? S().health() : null;
			if (!health) return;
			WLOG("store health: " + JSON.stringify(health));
			if (health.diskOK) return;
			const box = $("vocab-content");
			if (!box) return;
			box.appendChild(
				h("div", { class: "vocab-error", style: "padding:16px;color:#b91c1c" }, [
					h("div", { text: "⚠ 数据层未能初始化，本次为纯内存模式（关闭后不保留）" }),
					h("div", { text: "目标目录：" + health.dir }),
					h("div", { text: "失败原因：" + (health.error || "未知") })
				])
			);
		} catch (e) {
			WLOG("health check failed: " + e);
		}
	}

	/** 初始化崩溃时把错误直接画到窗口里 */
	function showFatal(e) {
		try {
			const box = doc.getElementById("vocab-content") || doc.documentElement;
			const msg = (e && (e.message || e.name)) || String(e);
			box.appendChild(
				h("div", { style: "padding:16px;color:#b91c1c;font-size:13px" }, [
					h("div", { text: "⚠ 生词本界面初始化失败：" + msg }),
					h("div", { text: "详情见 Zotero 数据目录同级的 startup.log" })
				])
			);
		} catch (e2) {}
	}

	function uninit() {
		stopSpeech();
		dictionaryCache.clear();
		translationSessions.clear();
		for (const observer of pronunciationObservers) observer.disconnect();
		pronunciationObservers.clear();
		for (const controller of languageRequests) controller.abort();
		if (unsub) unsub();
		unsub = null;
		contentFontStyle = null;
		doc = null;
		win = null;
	}

	let contentFontSize = 15;
	let contentFontStyle = null;
	function applyFontSize(size) {
		size = Math.min(24, Math.max(12, Number(size) || 15));
		contentFontSize = size;
		if (!contentFontStyle) {
			contentFontStyle = doc.createElementNS(XHTML, "style");
			contentFontStyle.id = "vocab-content-font-style";
			doc.documentElement.appendChild(contentFontStyle);
		}
		// Explicit pixel sizes override the fixed card/control font sizes in
		// vocab.css. Scope to reading views so the toolbar never scales.
		const roots = ['#vocab-content[data-view="entries"]', '#vocab-content[data-view="sources"]'];
		contentFontStyle.textContent = roots.map(root => `
${root}, ${root} * { font-size: ${size}px; }
${root} .vocab-term, ${root} .vocab-source-title { font-size: ${size + 3}px; }
`).join("\n");
		$("vocab-font-size").textContent = size + "px";
		$("vocab-font-smaller").disabled = size <= 12;
		$("vocab-font-larger").disabled = size >= 24;
		S().setPref("fontSize", "int", size);
	}
	const languageOptions = {translationProvider:"bing", audioProvider:"bing", fallback:true};
	function showLanguageSettings(show) {
		$("vocab-language-panel").hidden = !show;
		$("vocab-language-settings").setAttribute("aria-expanded", String(show));
		if (show) {
			$("vocab-settings-panel").hidden = true;
			$("vocab-translation-provider").focus();
		}
	}
	function bind() {
		$("vocab-language-settings").addEventListener("command", () => showLanguageSettings($("vocab-language-panel").hidden));
		$("vocab-language-close").addEventListener("command", () => {
			showLanguageSettings(false);
			$("vocab-language-settings").focus();
		});
		for (const [id, pref] of [["vocab-translation-provider","translationProvider"], ["vocab-audio-provider","audioProvider"]]) {
			const control = $(id);
			languageOptions[pref] = S().getPref(pref) || "bing";
			control.value = languageOptions[pref];
			control.addEventListener("change", () => {
				languageOptions[pref] = control.value; S().setPref(pref,"string",control.value);
				stopSpeech(); render();
			});
		}
		const fallback = $("vocab-language-fallback");
		languageOptions.fallback = S().getPref("languageFallback","bool") !== false;
		fallback.checked = languageOptions.fallback;
		fallback.addEventListener("change", () => {
			languageOptions.fallback = fallback.checked; S().setPref("languageFallback","bool",fallback.checked);
			stopSpeech(); render();
		});
		$("vocab-font-smaller").addEventListener("click", () => applyFontSize(contentFontSize - 1));
		$("vocab-font-larger").addEventListener("click", () => applyFontSize(contentFontSize + 1));
		$("vocab-font-reset").addEventListener("click", () => applyFontSize(15));
		$("vocab-search").addEventListener("input", (ev) => {
			state.q = ev.target.value;
			clearTimeout(searchTimer);
			searchTimer = setTimeout(render, 180);
		});

		bindMenu("vocab-sort", (v) => {
			state.sort = v;
			render();
		});
		bindMenuAction("vocab-export", (v) => {
			if (v === "import") return Zotero.Vocab.Exporter.importFromFile();
			return Zotero.Vocab.Exporter.exportAs(v, currentList());
		});

		// 「添加时自动翻译」开关：默认开启；关闭后释义退回为原文句子（不联网）
		const at = $("vocab-autotranslate");
		if (at) {
			try {
				at.checked = !!S().getPref("autoTranslate", "bool");
			} catch (e) {}
			at.addEventListener("command", () => {
				try {
					S().setPref("autoTranslate", "bool", !!at.checked);
				} catch (e) {}
			});
		}
		$("vocab-quiz").addEventListener("command", (ev) => {
			state.quiz = ev.target.checked;
			state.revealed.clear();
			render();
		});
		$("vocab-more").addEventListener("command", () => {
			showLanguageSettings(false);
			const p = $("vocab-settings-panel");
			p.hidden = !p.hidden;
		});
		$("vocab-panel-close").addEventListener("command", () => {
			$("vocab-settings-panel").hidden = true;
		});
		$("vocab-backup").addEventListener("command", async () => {
			const p = await S().backup("manual");
			Zotero.Vocab.Capture.toast(p ? "已备份：" + p.split(/[\\/]/).pop() : "备份失败");
		});
		$("vocab-open-dir").addEventListener("command", () => {
			try {
				Zotero.launchFile(S().baseDir());
			} catch (e) {
				Zotero.Vocab.Capture.toast("数据目录：" + S().baseDir());
			}
		});
		$("vocab-clear").addEventListener("command", async () => {
			const ps = Services.prompt;
			if (!ps.confirm(win, "清空生词本", "将清空全部词条，并自动生成一次备份。确定继续？")) return;
			await S().clearAll();
			render();
		});

		for (const tab of doc.querySelectorAll(".vocab-tab")) {
			tab.addEventListener("click", () => {
				for (const t of doc.querySelectorAll(".vocab-tab")) t.classList.remove("is-active");
				tab.classList.add("is-active");
				state.view = tab.getAttribute("data-view");
				render();
			});
		}

		// 内容区高度随窗口自适应：实测内容区顶部位置与状态栏实际高度，
		// 让内容区恰好填满窗口剩余空间（写死 offset 会因累计误差在窗口底部留白）。
		const fit = () => {
			const el = $("vocab-content");
			if (!el) return;
			let top = 0;
			let barH = 26;
			try {
				top = el.getBoundingClientRect().top;
				const bar = $("vocab-statusbar");
				if (bar) barH = bar.getBoundingClientRect().height;
			} catch (e) {}
			el.style.height = Math.max(240, Math.floor(win.innerHeight - top - barH)) + "px";
		};
		fit();
		win.addEventListener("resize", fit);

		// Ctrl/Cmd+F 聚焦搜索
		win.addEventListener("keydown", (ev) => {
			if ((ev.ctrlKey || ev.metaKey) && ev.key === "f") {
				ev.preventDefault();
				$("vocab-search").focus();
			}
			if (ev.key === "Escape") {
				if (!$("vocab-language-panel").hidden) {
					ev.preventDefault(); ev.stopPropagation();
					showLanguageSettings(false);
					$("vocab-language-settings").focus();
				}
				$("vocab-settings-panel").hidden = true;
			}
		});
	}

	/**
	 * 取 menulist 当前值。
	 * Firefox 140 的 XUL 元素改成了 custom element，selectedItem.value 不一定存在，
	 * 因此按 selectedItem.value → selectedItem 的 value 属性 → menulist.value 依次取。
	 */
	function menuValue(list) {
		try {
			const item = list.selectedItem;
			if (item) {
				if (item.value !== undefined && item.value !== null && item.value !== "") return item.value;
				const v = item.getAttribute && item.getAttribute("value");
				if (v) return v;
			}
			return list.value || "";
		} catch (e) {
			return "";
		}
	}

	function bindMenu(id, cb) {
		const list = $(id);
		list.addEventListener("command", () => cb(menuValue(list)));
	}
	function bindMenuAction(id, cb) {
		const list = $(id);
		list.addEventListener("command", async () => {
			const v = menuValue(list);
			if (!v) return;
			await cb(v);
			// 复位选中项文本，便于重复点击
			list.selectedIndex = 0;
		});
	}

	/* ---------------- 渲染 ---------------- */
	function currentList() {
		return S().search({ q: state.q, sort: state.sort });
	}

	function render() {
		if (!doc) return;
		for (const observer of pronunciationObservers) observer.disconnect();
		pronunciationObservers.clear();
		const content = clear($("vocab-content"));
		content.setAttribute("data-view", state.view);
		if (state.view === "entries") renderEntries(content);
		else if (state.view === "sources") renderSources(content);
		else renderStats(content);
	}

	function escapeRegExp(s) {
		return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}
	function markHTML(text, term, replacement) {
		let html = String(text).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
		try {
			const re = new RegExp("(" + escapeRegExp(term) + ")", "gi");
			html = html.replace(re, replacement ? replacement : "<mark>$1</mark>");
		} catch (e) {}
		return html;
	}

	// Session-only helpers: never call Store.update or serialize these results.
	const dictionaryCache = new Map();
	const translationSessions = new Map();
	const pronunciationObservers = new Set();
	const languageRequests = new Set();
	let playbackID = 0;
	let playingAudio = null;
	let speechWindow = null;
	async function requestJSON(url, options = {}, kind = "json") {
		const owner = win;
		if (!owner) throw new Error("窗口已关闭");
		const controller = new owner.AbortController();
		languageRequests.add(controller);
		const timer = owner.setTimeout(() => controller.abort(), 12000);
		try {
			const response = await owner.fetch(url, {...options, signal:controller.signal, cache:"no-store", credentials:"include"});
			if (!response.ok) throw new Error("服务暂不可用（" + response.status + "）");
			return await (kind === "blob" ? response.blob() : kind === "text" ? response.text() : response.json());
		} finally { owner.clearTimeout(timer); languageRequests.delete(controller); }
	}
	function providerOrder(kind) {
		const all = kind === "translation" ? ["bing","google"] : ["bing","haici","youdao","google"];
		const selected = languageOptions[kind === "translation" ? "translationProvider" : "audioProvider"];
		const first = all.includes(selected) ? selected : "bing";
		return languageOptions.fallback ? [first, ...all.filter(p => p !== first)] : [first];
	}
	function parseLanguageHTML(html) { return new win.DOMParser().parseFromString(html,"text/html"); }
	function dictionary(term, provider) {
		const key = provider + ":" + term;
		if (!dictionaryCache.has(key)) {
			const task = VocabLanguage.dictionary(provider,term,requestJSON,parseLanguageHTML)
				.catch(e => { dictionaryCache.delete(key); throw e; });
			dictionaryCache.set(key,task);
		}
		return dictionaryCache.get(key);
	}
	async function translateContext(text, providers) {
		for (const provider of providers) {
			if (!win) throw new Error("窗口已关闭");
			try {
				const value = await VocabLanguage.translate(provider,text,requestJSON,parseLanguageHTML);
				return value + "\n（" + VocabLanguage.names[provider] + "）";
			} catch (e) { if (provider === providers.at(-1)) throw new Error("翻译失败，请重试或切换服务：" + e.message); }
		}
	}
	function stopSpeech() {
		playbackID++;
		if (playingAudio) {
			const audio = playingAudio; playingAudio = null;
			audio.onerror = null; audio.onended = null;
			try { audio.pause(); audio.removeAttribute("src"); audio.load(); } catch (e) {}
			if (audio._vocabURL) { try { win.URL.revokeObjectURL(audio._vocabURL); } catch (e) {} }
		}
		try { speechWindow?.speechSynthesis?.cancel(); } catch (e) {}
		speechWindow = null;
	}
	function pronunciation(entry) {
		const ipa = h("span", {class: "vocab-ipa", text: "音标…"});
		const box = h("span", {class: "vocab-pronunciation"}, [ipa]);
		const message = h("span", {class:"vocab-audio-status", "aria-live":"polite"});
		const report = text => { if (message.isConnected) message.textContent = text; };
		const load = async () => {
			for (const provider of providerOrder("audio")) {
				if (!win) return;
				try {
					const rows = await dictionary(entry.term,provider);
					const text = [...new Set(rows.map(p => p.text).filter(Boolean))].join(" · ");
					if (text) { ipa.textContent = text; ipa.title = VocabLanguage.names[provider]; return; }
				} catch (e) {}
			}
			ipa.textContent = "暂无音标";
		};
		// Load only when this word is visible, avoiding requests for hidden cards.
		if (win.IntersectionObserver) {
			const observer = new win.IntersectionObserver(items => {
				if (items.some(item => item.isIntersecting)) { observer.disconnect(); pronunciationObservers.delete(observer); void load(); }
			});
			pronunciationObservers.add(observer);
			observer.observe(box);
		} else { void load(); }
		for (const [label, accent, lang] of [["美式", "us", "en-US"], ["英式", "uk", "en-GB"]]) {
			const button = h("button", {type:"button", class:"vocab-mini", text:label, title:label + "发音"});
			button.addEventListener("click", async ev => {
				ev.preventDefault(); ev.stopPropagation(); button.disabled = true;
				report("加载发音…");
				try {
					stopSpeech();
					const requestID = playbackID;
					let lastError;
					for (const provider of providerOrder("audio")) {
						if (!win || requestID !== playbackID || !button.isConnected) return;
						try {
							const rows = await dictionary(entry.term,provider);
							const match = rows.find(p => p.accent === accent && p.audio);
							if (!match) throw new Error("暂无该口音录音");
							const url = new win.URL(match.audio);
							if (url.protocol !== "https:") throw new Error("发音地址不可用");
							const blob = await requestJSON(url.href,{},"blob");
							if (!win || requestID !== playbackID || !button.isConnected) return;
							if (!blob.size || /text|json/.test(blob.type)) throw new Error("未返回音频");
							const audio = new win.Audio();
							const owner = win;
							playingAudio = audio;
							audio._vocabURL = owner.URL.createObjectURL(blob); audio.src = audio._vocabURL;
							try {
								await new Promise((resolve,reject) => {
									const timer = owner.setTimeout(() => finish(new Error("播放超时")),12000);
									function finish(error) { owner.clearTimeout(timer); error ? reject(error) : resolve(); }
									audio.onerror = () => finish(new Error("发音加载失败"));
									Promise.resolve(audio.play()).then(() => finish(),finish);
								});
							} catch (e) {
								audio.onerror = null; audio.pause(); audio.removeAttribute("src"); audio.load();
								owner.URL.revokeObjectURL(audio._vocabURL); if (playingAudio === audio) playingAudio = null;
								throw e;
							}
							if (requestID !== playbackID) return;
							if (match.text) ipa.textContent = match.text;
							report(VocabLanguage.names[provider]);
							audio.onerror = () => { if (requestID === playbackID) report("播放中断，请重试"); };
							audio.onended = () => { if (requestID === playbackID) stopSpeech(); };
							return;
						} catch (e) { lastError = e; }
					}
					throw new Error("发音失败，请重试或切换服务：" + (lastError?.message || "暂无录音"));
				} catch (e) { report(e.message || "发音失败，请重试"); }
				finally { button.disabled = false; }
			});
			box.appendChild(button);
		}
		box.appendChild(message);
		return box;
	}
	function translationControl(text) {
		const providers = providerOrder("translation");
		const key = JSON.stringify([providers,text]);
		let session = translationSessions.get(key);
		if (!session) {
			session = {value:"", error:"", expanded:false, pending:null, listeners:new Set()};
			translationSessions.set(key, session);
		}
		const result = h("div", {class:"vocab-inline-translation", "aria-live":"polite"});
		const button = h("button", {type:"button", class:"vocab-mini", title:"联网翻译为中文，仅本次会话显示"});
		const refresh = () => {
			result.hidden = !session.expanded;
			result.textContent = session.pending ? "翻译中…" : session.error || session.value;
			button.disabled = !!session.pending;
			button.textContent = session.pending ? "翻译中…" : session.value ? (session.expanded ? "收起翻译" : "显示翻译") : session.error ? "重试翻译" : "翻译原文";
		};
		const notify = () => {
			for (const item of session.listeners) {
				if (!item.button.isConnected) session.listeners.delete(item);
				else item.refresh();
			}
		};
		for (const item of session.listeners) if (!item.button.isConnected) session.listeners.delete(item);
		session.listeners.add({button, refresh});
		refresh();
		button.addEventListener("click", async ev => {
			ev.preventDefault(); ev.stopPropagation();
			if (session.pending) return;
			if (session.value) { session.expanded = !session.expanded; notify(); return; }
			session.expanded = true; session.error = "";
			session.pending = translateContext(text,providers).then(value => { session.value = value; })
				.catch(e => { session.error = e.message || "翻译失败，请重试"; })
				.finally(() => { session.pending = null; notify(); });
			notify();
			await session.pending;
		});
		return h("div", {class:"vocab-translation", onclick:ev => ev.stopPropagation()}, [button, result]);
	}

	/** 上下文句子：把目标词以 <mark> 标出，自测模式下打码 */
	function contextNode(ctx, entry) {
		const text = ctx.text || "";
		if (!state.quiz) return h("span", { class: "vocab-ctx-text", html: markHTML(text, entry.term) });
		return h("span", {
			class: "vocab-ctx-text is-blanked",
			html: markHTML(text, entry.term, "＿＿＿＿＿")
		});
	}

	/* ---------------- 释义（点击即改） ---------------- */
	/**
	 * 释义块。收录时自动填入的是上下文原句，故标记为「原文摘录」；
	 * 用户点击后原地变成输入框，改写为自己的理解——这是本窗口唯一的输入场景。
	 */
	function defBlock(entry, ctx) {
		const text = entry.definition || "";
		const isAuto = !!text && !!ctx.text && text === ctx.text;
		const row = h("div", { class: "vocab-def" });
		row.appendChild(h("span", { class: "vocab-label", text: "释义" }));

		const view = h("div", {
			class: "vocab-def-text" + (text ? (isAuto ? " is-auto" : "") : " is-empty"),
			title: "点击改写释义",
			text: text || "中文释义由百度翻译自动生成，点击可改写为自己的理解"
		});
		view.addEventListener("click", (ev) => {
			ev.stopPropagation();
			startDefEdit(entry, view);
		});
		row.appendChild(view);
		if (isAuto) row.appendChild(h("span", { class: "vocab-hint", text: "原文摘录 · 点击改写" }));
		return row;
	}

	function startDefEdit(entry, viewEl) {
		const ta = doc.createElementNS(XHTML, "textarea");
		ta.className = "vocab-def-input";
		ta.rows = 3;
		ta.value = entry.definition || "";
		ta.placeholder = "用自己的话概括这个词在此语境中的含义…";
		let closed = false;
		const finish = (save) => {
			if (closed) return;
			closed = true;
			const v = S().norm(ta.value);
			if (save && v !== (entry.definition || "")) S().update(entry.id, { definition: v });
			else render();
		};
		ta.addEventListener("blur", () => finish(true));
		ta.addEventListener("keydown", (ev) => {
			ev.stopPropagation();
			if (ev.key === "Escape") {
				ev.preventDefault();
				finish(false);
			} else if (ev.key === "Enter" && !ev.shiftKey) {
				ev.preventDefault();
				finish(true);
			}
		});
		ta.addEventListener("click", (ev) => ev.stopPropagation());
		viewEl.parentNode.replaceChild(ta, viewEl);
		ta.focus();
		try {
			ta.setSelectionRange(ta.value.length, ta.value.length);
		} catch (e) {}
	}

	/** 出处一行：题名 / 作者 / 年份 / 页码 */
	function srcLine(ctx) {
		return h("div", { class: "vocab-src" }, [
			ctx.title ? h("span", { class: "vocab-src-title", text: ctx.title, title: "跳转到原文", onclick: () => locate(ctx) }) : null,
			ctx.authors ? h("span", { class: "vocab-muted", text: ctx.authors }) : null,
			ctx.year ? h("span", { class: "vocab-muted", text: ctx.year }) : null,
			ctx.pageLabel ? h("span", { class: "vocab-page", text: `p.${ctx.pageLabel}` }) : null
		]);
	}

	function entryCard(entry) {
		const ctx = (entry.contexts && entry.contexts[0]) || {};
		const revealed = state.revealed.has(entry.id);
		const hideAnswer = state.quiz && !revealed;

		const head = h("div", { class: "vocab-card-head" }, [
			h("button", { type: "button", class: "vocab-term vocab-term-link", text: hideAnswer ? "＿＿＿＿＿" : entry.term, title: "跳转到原文", onclick: () => locate(ctx) }),
			!hideAnswer ? pronunciation(entry) : null,
			h("div", { class: "vocab-spacer" }),
			(entry.count || 1) > 1
				? h("span", { class: "vocab-count", title: "在不同句子/文献中重复收录的次数", text: `×${entry.count}` })
				: null,
			state.quiz
				? h("button", {
						class: "vocab-mini",
						type: "button",
						text: revealed ? "重新遮蔽" : "显示答案",
						onclick: (ev) => {
							ev.stopPropagation();
							if (revealed) state.revealed.delete(entry.id);
							else state.revealed.add(entry.id);
							render();
						}
					})
				: null,
			h("button", {
				class: "vocab-mini is-danger",
				type: "button",
				text: "删除",
				onclick: (ev) => {
					ev.stopPropagation();
					if (Services.prompt.confirm(win, "删除词条", `确定删除《${entry.term}》？`)) {
						S().remove(entry.id);
					}
				}
			})
		]);

		const body = h("div", { class: "vocab-card-body" });
		if (!hideAnswer) body.appendChild(defBlock(entry, ctx));

		// 原文句子仅在「释义已被改写」或自测模式下才单独展示，避免与释义重复
		if (ctx.text) {
			const ownDef = !!entry.definition && entry.definition !== ctx.text;
			if (hideAnswer || ownDef) {
				body.appendChild(
					h("blockquote", { class: "vocab-ctx" }, [
						ownDef ? h("span", { class: "vocab-label", text: "原文" }) : null,
						contextNode(ctx, entry),
						translationControl(ctx.text),
						srcLine(ctx)
					])
				);
			} else {
				body.appendChild(translationControl(ctx.text));
				body.appendChild(srcLine(ctx));
			}
		}

		if ((entry.contexts || []).length > 1) {
			body.appendChild(
				h("details", { class: "vocab-more-ctx" }, [
					h("summary", { text: `另有 ${entry.contexts.length - 1} 处上下文` }),
					h(
						"div",
						{},
						entry.contexts.slice(1).map((c) =>
							h("div", { class: "vocab-ctx-mini", onclick: () => locate(c) }, [
								h("span", { html: markHTML(c.text || "", entry.term) }),
								translationControl(c.text || ""),
								h("span", { class: "vocab-muted", text: ` — ${c.title || ""} ${c.pageLabel ? "p." + c.pageLabel : ""}` })
							])
						)
					)
				])
			);
		}

		return h("div", { class: "vocab-card" + (hideAnswer ? " is-quiz" : "") }, [head, body]);
	}

	function renderEntries(container) {
		const list = currentList();
		const filtered = state.sourceFilter
			? list.filter((e) => e.contexts.some((c) => String(c.itemID || c.title) === String(state.sourceFilter)))
			: list;
		if (!filtered.length) {
			container.appendChild(
				h("div", { class: "vocab-empty" }, [
					h("div", { class: "vocab-empty-title", text: "还没有词条" }),
					h("div", {
						class: "vocab-muted",
						text: "在阅读器中划选一个陌生词汇，点击浮层里的「＋ 加入生词本」（或按 Ctrl+Alt+W），词汇与上下文句子会直接收录，无需填写任何表单。"
					}),
					h("div", {
					class: "vocab-muted",
					text: "收录时会自动调用百度翻译（国内直连）生成中文释义并保存；之后在本窗口点击释义即可改写为自己的理解。"
				})
				])
			);
		} else {
			const grid = h("div", { class: "vocab-list" });
			for (const e of filtered) grid.appendChild(entryCard(e));
			container.appendChild(grid);
		}
		setStatus(`共 ${S().entries().length} 条词条 · 当前显示 ${filtered.length} 条`);
	}

	/** 跳到「词条」视图并以该词检索 */
	function focusTerm(term) {
		state.view = "entries";
		state.q = term;
		for (const t of doc.querySelectorAll(".vocab-tab")) {
			t.classList.toggle("is-active", t.getAttribute("data-view") === "entries");
		}
		$("vocab-search").value = term;
		render();
	}

	function renderSources(container) {
		const sources = S().sources();
		if (!sources.length) {
			container.appendChild(h("div", { class: "vocab-empty" }, h("div", { class: "vocab-muted", text: "尚无来源文献记录" })));
			return;
		}
		for (const s of sources) {
			const terms = S()
				.entries()
				.filter((e) => e.contexts.some((c) => String(c.itemID || c.title) === String(s.itemID || s.title)));
			const block = h("div", { class: "vocab-source" }, [
				h("div", { class: "vocab-source-head" }, [
					h("span", { class: "vocab-source-title", text: s.title }),
					h("span", { class: "vocab-muted", text: [s.authors, s.year].filter(Boolean).join(" · ") }),
					h("div", { class: "vocab-spacer" }),
					h("span", { class: "vocab-count", text: `${terms.length} 词` }),
					s.itemID
						? h("button", {
								class: "vocab-mini",
								type: "button",
								text: "打开文献",
								onclick: () => Zotero.Vocab.Window.locate(s.itemID)
							})
						: null
				]),
				h(
					"div",
					{ class: "vocab-source-terms" },
					terms.map((t) =>
						h("button", {
							class: "vocab-term-pill",
							type: "button",
							text: t.term,
							title: t.definition || (t.contexts[0] && t.contexts[0].text) || "",
							onclick: () => focusTerm(t.term)
						})
					)
				)
			]);
			const sourceKey = String(s.itemID || s.title);
			const detail = h("div", {class:"vocab-source-details"});
			let rendered = false;
			const toggle = h("button", {type:"button", class:"vocab-mini"});
			const updateDetails = () => {
				const expanded = state.expandedSources.has(sourceKey);
				detail.hidden = !expanded;
				toggle.textContent = expanded ? "收起详情" : "展开详情";
				toggle.setAttribute("aria-expanded", String(expanded));
				if (expanded && !rendered) {
					for (const term of terms) {
						// Show this document's contexts first, without mutating the stored entry.
						const matching = c => String(c.itemID || c.title) === sourceKey;
						const contexts = term.contexts.filter(matching).concat(term.contexts.filter(c => !matching(c)));
						detail.appendChild(entryCard({...term, contexts}));
					}
					rendered = true;
				}
			};
			toggle.addEventListener("click", ev => {
				ev.preventDefault(); ev.stopPropagation();
				if (state.expandedSources.has(sourceKey)) state.expandedSources.delete(sourceKey);
				else state.expandedSources.add(sourceKey);
				updateDetails();
			});
			block.firstChild.appendChild(toggle);
			block.appendChild(detail);
			updateDetails();
			container.appendChild(block);
		}
		setStatus(`来自 ${sources.length} 篇文献`);
	}

	function bar(label, value, max, color) {
		return h("div", { class: "vocab-bar-row" }, [
			h("span", { class: "vocab-bar-label", text: label }),
			h("div", { class: "vocab-bar-track" }, [
				h("div", {
					class: "vocab-bar-fill",
					style: `width:${max ? Math.max(2, Math.round((value / max) * 100)) : 0}%;background:${color || "#4f46e5"}`
				})
			]),
			h("span", { class: "vocab-bar-value", text: String(value) })
		]);
	}

	function renderStats(container) {
		const st = S().stats();
		const wrap = h("div", { class: "vocab-stats" });

		wrap.appendChild(
			h("div", { class: "vocab-kpis" }, [
				h("div", { class: "vocab-kpi" }, [h("b", { text: String(st.total) }), h("span", { text: "词条总数" })]),
				h("div", { class: "vocab-kpi" }, [h("b", { text: String(st.contexts) }), h("span", { text: "上下文句子" })]),
				h("div", { class: "vocab-kpi" }, [
					h("b", { text: String(st.sources.length) }),
					h("span", { text: "来源文献" })
				])
			])
		);

		const topBox = h("div", { class: "vocab-panel-card" }, [
			h("h3", { text: "高频词汇（重复遇到却仍陌生的词会浮到这里）" })
		]);
		const maxT = Math.max(1, ...st.top.map((e) => e.count || 0));
		for (const e of st.top.slice(0, 12)) {
			topBox.appendChild(
				h("div", { class: "vocab-top-row", onclick: () => focusTerm(e.term) }, [
					h("span", { class: "vocab-top-term", text: e.term }),
					h("div", { class: "vocab-bar-track" }, [
						h("div", { class: "vocab-bar-fill", style: `width:${Math.max(3, ((e.count || 0) / maxT) * 100)}%` })
					]),
					h("span", { class: "vocab-bar-value", text: String(e.count || 0) })
				])
			);
		}
		wrap.appendChild(topBox);

		const trend = h("div", { class: "vocab-panel-card" }, [h("h3", { text: "近 30 天收录趋势" })]);
		const spark = h("div", { class: "vocab-spark" });
		const maxD = Math.max(1, ...st.days.map((d) => d.count));
		for (const d of st.days) {
			spark.appendChild(
				h("div", {
					class: "vocab-spark-col",
					title: `${d.key}：${d.count} 条`,
					style: `height:${Math.max(3, (d.count / maxD) * 100)}%`
				})
			);
		}
		trend.appendChild(spark);
		wrap.appendChild(trend);

		container.appendChild(wrap);
		setStatus(`共 ${st.total} 条词条`);
	}

	function setStatus(text) {
		const el = $("vocab-status");
		if (el) el.value = text;
	}

	// Temporary page overlays are never saved as Zotero annotations.
	const jumpHighlights = new WeakMap();
	async function highlightJump(reader, position) {
		if (!reader || typeof reader !== "object" || !Number.isInteger(position?.pageIndex) || !position.rects?.length) return;
		const host = Zotero.getMainWindow();
		jumpHighlights.get(reader)?.();
		let cancelled = false;
		let timer = null;
		const nodes = [];
		const cleanup = () => {
			cancelled = true;
			if (timer !== null) host.clearTimeout(timer);
			for (const node of nodes) node.remove();
			if (jumpHighlights.get(reader) === cleanup) jumpHighlights.delete(reader);
		};
		jumpHighlights.set(reader, cleanup);
		try {
			// Newly opened PDFs may not have rendered the target page yet.
			for (let attempt = 0; attempt < 40 && !cancelled; attempt++) {
				const view = reader._internalReader?._primaryView;
				const pdf = view?._iframeWindow?.PDFViewerApplication?.pdfViewer;
				const page = pdf?.getPageView(position.pageIndex);
				if (page?.div?.isConnected && page.viewport && page.div.getBoundingClientRect().height > 0) {
					for (const rect of position.rects) {
						if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite)) continue;
						const [x1, y1, x2, y2] = page.viewport.convertToViewportRectangle(rect);
						const node = page.div.ownerDocument.createElement('div');
						node.setAttribute('aria-hidden', 'true');
						node.style.cssText = `position:absolute;pointer-events:none;z-index:100;left:${Math.min(x1,x2)}px;top:${Math.min(y1,y2)}px;width:${Math.abs(x2-x1)}px;height:${Math.abs(y2-y1)}px;background:rgba(255,193,7,.45);outline:2px solid #e59400;border-radius:2px;`;
						page.div.appendChild(node);
						nodes.push(node);
					}
					timer = host.setTimeout(cleanup, 3000);
					return;
				}
				await new Promise(resolve => host.setTimeout(resolve, 125));
			}
			cleanup();
		} catch (e) {
			cleanup();
			WLOG("Temporary jump highlight unavailable: " + e);
		}
	}

	/** 打开收藏对应的附件，并优先使用保存的选区位置。 */
	async function locate(source) {
		try {
			const ctx = { ...(typeof source === "object" && source ? source : { itemID: source }) };
			if (ctx.sourceLibrary === "user") ctx.libraryID = Zotero.Libraries.userLibraryID;
			else if (ctx.sourceLibrary?.startsWith("group:")) {
				ctx.libraryID = Zotero.Groups.get(Number(ctx.sourceLibrary.slice(6)))?.libraryID;
			}
			if (ctx.sourceLibrary && ctx.libraryID == null) throw new Error("来源文献库未同步");
			let item = ctx.attachmentKey && ctx.libraryID != null
				? Zotero.Items.getByLibraryAndKey(ctx.libraryID, ctx.attachmentKey)
				: ctx.attachmentID ? Zotero.Items.get(ctx.attachmentID) : null;
			if (!item && (ctx.attachmentID || ctx.attachmentKey)) throw new Error("原附件已被删除");
			if (!item) {
				item = ctx.key && ctx.libraryID != null
					? Zotero.Items.getByLibraryAndKey(ctx.libraryID, ctx.key)
					: ctx.itemID ? Zotero.Items.get(ctx.itemID) : null;
				if (item && !item.isAttachment()) item = await item.getBestAttachment();
			}
			if (!item || item.deleted || !item.isAttachment()) throw new Error("找不到原文附件");
			const location = ctx.location || (ctx.pageLabel ? { pageNumber: String(ctx.pageLabel) } : undefined);
			Zotero.getMainWindow().focus();
			const reader = await Zotero.Reader.open(item.id, location);
			// Reader.open may return undefined when restoring an unloaded tab.
			const activeReader = reader || Zotero.Reader.getByTabID?.(Zotero.getMainWindow().Zotero_Tabs?.selectedID);
			void highlightJump(activeReader, location?.position);
		} catch (e) {
			Zotero.logError(e);
			Zotero.Vocab.Capture.toast("无法打开原文，请检查附件是否仍存在且已下载");
		}
	}

	/** 供外部（阅读器收藏后）调用，刷新已打开的窗口 */
	function refresh() {
		if (!doc) return;
		render();
	}

	return { init, uninit, open, refresh, render, locate, currentList, state };
})();

/**
 * 把模块挂到 Zotero.Vocab 上。
 * 若窗口作用域里根本没有 Zotero（vocabWindow.xhtml 少了 include.js），
 * 上面的 `Zotero.Vocab.Window = ...` 会抛 ReferenceError 导致整份脚本作废 ——
 * 窗口能打开但内容区永远空白，且没有任何报错。这里改成显式挂载 + 可见兜底提示。
 */
(function () {
	if (typeof Zotero !== "undefined" && Zotero.Vocab) {
		Zotero.Vocab.Window = __vocabWindowModule;
		return;
	}
	try {
		window.addEventListener(
			"load",
			() => {
				const box = document.getElementById("vocab-content");
				if (!box) return;
				const d = document.createElementNS("http://www.w3.org/1999/xhtml", "div");
				d.setAttribute("style", "padding:16px;color:#b91c1c;font-size:13px;line-height:1.7");
				d.textContent =
					"⚠ 生词本脚本未挂载：窗口作用域内找不到 Zotero。" +
					"请确认 vocabWindow.xhtml 已引入 chrome://zotero/content/include.js。";
				box.appendChild(d);
			},
			{ once: true }
		);
	} catch (e) {}
})();
