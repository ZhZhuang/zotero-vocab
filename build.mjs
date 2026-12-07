/**
 * build.mjs —— 把插件目录打包为可安装的 .xpi
 * 用法：node build.mjs [版本号]
 * 输出：dist/vocab-<version>.xpi
 *
 * 极简 ZIP 写入实现（deflate），不依赖任何第三方库。
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const EXCLUDE = new Set(["node_modules", "dist", "docs", ".git", ".workbuddy", ".vscode"]);
const EXCLUDE_FILES = new Set([".DS_Store", "Thumbs.db", "startup.log", "build.mjs"]);
/** 运行期生成的日志文件一律不进安装包 */
function isLog(name) {
	return /\.log$/i.test(name);
}
/** 开发期辅助文件（构建脚本 / 临时校验产物 / 诊断输出）不进安装包 */
function isDev(name) {
	return /\.(txt|mjs|tmp)$/i.test(name);
}

/** 以 _ 或 . 开头的路径一律视为开发期临时文件，不进安装包 */
function isTemp(name) {
	return name.startsWith("_") || name.startsWith(".");
}

function crc32(buf) {
	let table = crc32.table;
	if (!table) {
		table = crc32.table = new Int32Array(256);
		for (let i = 0; i < 256; i++) {
			let c = i;
			for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			table[i] = c;
		}
	}
	let crc = -1;
	for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
	return (crc ^ -1) >>> 0;
}

function dosDateTime(d) {
	const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (Math.floor(d.getSeconds() / 2) & 0x1f);
	const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
	return { time, date };
}

function walk(dir, base = "", out = []) {
	for (const name of fs.readdirSync(dir)) {
		if (EXCLUDE.has(name) || isTemp(name)) continue;
		const full = path.join(dir, name);
		const rel = base ? `${base}/${name}` : name;
		const stat = fs.statSync(full);
		if (stat.isDirectory()) walk(full, rel, out);
		else if (!EXCLUDE_FILES.has(name) && !isLog(name) && !isDev(name)) out.push({ rel, full, mtime: stat.mtime });
	}
	return out;
}

function buildZip(files) {
	const chunks = [];
	const central = [];
	let offset = 0;

	for (const f of files) {
		const name = Buffer.from(f.rel, "utf8");
		const raw = fs.readFileSync(f.full);
		const comp = zlib.deflateRawSync(raw, { level: 9 });
		const crc = crc32(raw);
		const { time, date } = dosDateTime(f.mtime);

		const lfh = Buffer.alloc(30);
		lfh.writeUInt32LE(0x04034b50, 0);
		lfh.writeUInt16LE(20, 4);
		lfh.writeUInt16LE(0x0800, 6); // UTF-8 文件名
		lfh.writeUInt16LE(8, 8); // deflate
		lfh.writeUInt16LE(time, 10);
		lfh.writeUInt16LE(date, 12);
		lfh.writeUInt32LE(crc, 14);
		lfh.writeUInt32LE(comp.length, 18);
		lfh.writeUInt32LE(raw.length, 22);
		lfh.writeUInt16LE(name.length, 26);
		lfh.writeUInt16LE(0, 28);

		chunks.push(lfh, name, comp);

		const cdh = Buffer.alloc(46);
		cdh.writeUInt32LE(0x02014b50, 0);
		cdh.writeUInt16LE(20, 4);
		cdh.writeUInt16LE(20, 6);
		cdh.writeUInt16LE(0x0800, 8);
		cdh.writeUInt16LE(8, 10);
		cdh.writeUInt16LE(time, 12);
		cdh.writeUInt16LE(date, 14);
		cdh.writeUInt32LE(crc, 16);
		cdh.writeUInt32LE(comp.length, 20);
		cdh.writeUInt32LE(raw.length, 24);
		cdh.writeUInt16LE(name.length, 28);
		cdh.writeUInt16LE(0, 30);
		cdh.writeUInt16LE(0, 32);
		cdh.writeUInt16LE(0, 34);
		cdh.writeUInt16LE(0, 36);
		cdh.writeUInt32LE(0, 38);
		cdh.writeUInt32LE(offset, 42);
		central.push(cdh, name);

		offset += lfh.length + name.length + comp.length;
	}

	const centralSize = central.reduce((n, b) => n + b.length, 0);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(files.length, 8);
	eocd.writeUInt16LE(files.length, 10);
	eocd.writeUInt32LE(centralSize, 12);
	eocd.writeUInt32LE(offset, 16);
	eocd.writeUInt16LE(0, 20);

	return Buffer.concat([...chunks, ...central, eocd]);
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));

// Zotero 8/9/10 的清单强校验：这三个字段缺失（或为空字符串）时，
// 安装会抛 "Extension is invalid"，前端只显示成含糊的「可能无法与该版本兼容」。
const bss = manifest.applications?.zotero || {};
const REQUIRED = ["id", "update_url", "strict_max_version"];
const missing = REQUIRED.filter((k) => !bss[k]);
if (missing.length) {
	console.error("✖ manifest.json 缺少 Zotero 要求的必填字段：");
	for (const k of missing) console.error("    applications.zotero." + k);
	console.error("  参考 Extension.sys.mjs: applications.zotero.{id,update_url,strict_max_version}");
	process.exit(1);
}
const version = process.argv[2] || manifest.version;
if (version !== manifest.version) {
	manifest.version = version;
	fs.writeFileSync(path.join(root, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}

// Only ship plugin resources; unrelated workspace files must never enter XPI.
const files = walk(root).filter(f => f.rel.startsWith("chrome/") ||
	["bootstrap.js", "manifest.json", "LICENSE", "README.md"].includes(f.rel));
const dist = path.join(root, "dist");
fs.mkdirSync(dist, { recursive: true });
const target = path.join(dist, `vocab-${version}.xpi`);
fs.writeFileSync(target, buildZip(files));
console.log(`✔ 已打包 ${files.length} 个文件 → ${target}`);
for (const f of files) console.log("  · " + f.rel);
