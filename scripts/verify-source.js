// 只读校验已安装的原版代码。只访问清单中的源文件，不加载插件、配置或用户数据。
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const clone = fileURLToPath(new URL('../', import.meta.url));
const original = resolve(process.argv[2] ?? join(homedir(), '.dsh/profiles/desktop/node_modules/dsh-fish-soul'));
const manifestName = 'upstream-sha256.json';
const identity = stat => `${stat.dev}:${stat.ino}`;
const inspect = path => lstatSync(path, { bigint: true });

function checkDirectory(path) {
	const info = inspect(path);
	if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`需要独立目录：${path}`);
}

function checkFile(path) {
	const info = inspect(path);
	if (info.isSymbolicLink() || !info.isFile()) throw new Error('文件缺失或包含符号链接');
	return info;
}

function verify() {
	checkDirectory(original);
	checkDirectory(clone);
	const manifestPath = join(clone, manifestName);
	checkFile(manifestPath);
	const records = Object.entries(JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')));
	if (!records.length) throw new Error('原版文件清单为空');
	const originals = new Map();
	const expected = new Set();
	const problems = [];
	let unchanged = 0;
	for (const [file, digest] of records) {
		if (!/^(?:package\.json|README\.md|cordis\.patch\.yml|lib\/(?:[\w-]+\/)*(?:[\w.-]+\.(?:m?js|css|md)|LICENSE))$/.test(file)
			|| !/^[a-f\d]{64}$/i.test(digest)) throw new Error('原版文件清单格式错误');
		expected.add(file === 'README.md' ? 'UPSTREAM.md' : file);
		try {
			let dir = original;
			for (const part of file.split('/').slice(0, -1)) {
				dir = join(dir, part);
				checkDirectory(dir);
			}
			const path = join(original, file);
			originals.set(identity(checkFile(path)), file);
			const hash = createHash('sha256').update(readFileSync(path)).digest('hex');
			if (hash === digest.toLowerCase()) unchanged++;
			else problems.push(`原版内容变化：${file}`);
		} catch (error) {
			problems.push(`原版文件无法校验：${file} (${error.code ?? error.message})`);
		}
	}

	// 对比跨文件的卷号与文件 ID，避免遗漏重命名后的硬链接。原包自身可能由 pnpm 硬链接安装。
	let checked = 0;
	function scan(relative = '') {
		for (const name of readdirSync(join(clone, relative))) {
			if (!relative && !['lib', 'test', 'scripts', 'README.md', manifestName].includes(name) && !expected.has(name)) continue;
			const file = relative ? `${relative}/${name}` : name;
			const stat = inspect(join(clone, file));
			if (stat.isSymbolicLink()) problems.push(`副本含符号链接：${file}`);
			else if (stat.isDirectory()) scan(file);
			else if (stat.isFile()) {
				expected.delete(file);
				const source = originals.get(identity(stat));
				if (source) problems.push(`副本与原版共用文件：${file} → ${source}`);
				checked++;
			}
		}
	}
	scan();
	for (const file of expected) problems.push(`副本缺少文件：${file}`);
	console.log(`原版 SHA-256 一致 ${unchanged}/${records.length}，副本检查 ${checked} 个文件，发现 ${problems.length} 项问题。`);
	if (problems.length) {
		console.error(problems.join('\n'));
		process.exitCode = 1;
	}
}

try {
	verify();
} catch (error) {
	console.error('原版代码校验失败：', error.message);
	process.exitCode = 1;
}
