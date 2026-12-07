/* global Zotero, Services, fetch, AbortController */
/**
 * translate.js —— 百度翻译（免密网页接口 fanyi.baidu.com/sug）
 *
 * 设计原则：
 * - 不连任何国外接口；仅调用百度翻译的「联想词」接口（国内直连、免 API Key、免 sign）。
 * - 仅在「添加生词」时由 capture.js 后台异步调用一次，把选中词译成中文释义并保存；
 *   生词本展示时只读取已存的释义，绝不重复联网。
 * - 任何失败都返回 null，由上层降级为「原句」或留空，绝不阻塞收藏流程。
 * - 在 chrome://（系统主体）上下文里 fetch 不受 CORS 限制，可自由跨域请求。
 *
 * 注：百度 sug 是词典/联想接口，最适合「单词 / 短语」级别的中文释义；
 *     若选中整句无匹配，则走 capture.js 的原句兜底。
 */
Zotero.Vocab.Translate = (function () {
	const SUG = "https://fanyi.baidu.com/sug?kw=";
	const TIMEOUT = 8000;
	/** 联想词接口对单词/短语效果最好，过长截断避免无谓请求 */
	const MAX_LEN = 80;
	/** 去掉释义开头的词性标记，例如 "n. 认识论" -> "认识论" */
	const POS_RE = /^(?:[a-z]{1,4})\.\s+/i;

	/** 带超时（与可中断信号）的 GET，返回一个已 fetch 的 Response */
	function getWithTimeout(url) {
		let ctrl = null;
		let timer = null;
		const opts = { method: "GET", redirect: "follow" };
		if (typeof AbortController !== "undefined") {
			ctrl = new AbortController();
			opts.signal = ctrl.signal;
			timer = setTimeout(() => {
				try {
					ctrl.abort();
				} catch (e) {}
			}, TIMEOUT);
		}
		try {
			return fetch(url, opts);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	/** 取第一个结果的中文释义，并去掉词性前缀 */
	function extract(json) {
		let arr = null;
		try {
			arr = json && json.data;
		} catch (e) {}
		if (!Array.isArray(arr) || !arr.length) return null;
		let v = arr[0] && arr[0].v;
		if (!v) return null;
		v = String(v).trim();
		v = v.replace(POS_RE, "").trim();
		return v || null;
	}

	async function viaBaidu(text) {
		const q = String(text).trim().slice(0, MAX_LEN);
		const url = SUG + encodeURIComponent(q);
		const r = await getWithTimeout(url);
		if (!r.ok) throw new Error("baidu http " + r.status);
		const j = await r.json();
		if (j && j.errno && j.errno !== 0) throw new Error("baidu errno " + j.errno);
		const def = extract(j);
		if (!def) throw new Error("baidu empty");
		return def;
	}

	/**
	 * 把文本翻译成中文。
	 * @param {string} text 待翻译文本（单词/短语最佳）
	 * @param {string} to   目标语言（百度 sug 固定出中文，保留参数仅为兼容签名）
	 * @param {string} from 源语言（保留参数仅为兼容签名，sug 自动识别）
	 * @returns {Promise<string|null>} 中文释义；失败返回 null
	 */
	async function translate(text, to, from) {
		if (!text || !String(text).trim()) return null;
		try {
			return await viaBaidu(text);
		} catch (e) {
			Zotero.Vocab.log && Zotero.Vocab.log("translate(baidu) failed: " + ((e && e.message) || e));
			return null;
		}
	}

	return { translate };
})();
