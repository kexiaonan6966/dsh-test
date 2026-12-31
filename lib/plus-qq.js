import { createHash } from 'node:crypto';
import { createServer } from 'node:net';

const OLD = 'dsh-fish-soul';
const CONFLICT = '检测到老鱼仍在 DSH 中加载。请先停用老鱼，再重新开启 Plus 的 QQ 接入。';
const UNKNOWN = '无法确认 DSH 中老鱼的启用状态，已阻止 Plus 接管 QQ。请检查宿主是否支持 Cordis 插件注册表。';

// 原版没有互斥协议，且运行中可热开启 QQ。只要宿主还装载着它就不能接管。
// 不读取原版配置、令牌或聊天数据。未启用的插件没有活动的 Cordis fiber。
function hasOldFish(ctx) {
	for (const runtime of ctx.registry.values()) {
		if (runtime.name === OLD && runtime.fibers?.length !== 0) return true;
		for (const fiber of runtime.fibers ?? []) {
			if (fiber.entry?.options?.name === OLD) return true;
		}
	}
	return false;
}

// 不同进程、不同数据目录也要按登录账号互斥。仅占用 OS 名字，不创建文件，
// 不读写连接内容；掉线、停止或进程退出时释放。名字中不出现明文 QQ 号。
function lockAddress(id) {
	const digest = createHash('sha256').update('fish-soul-plus/qq/' + id).digest();
	const name = 'fish-soul-plus-qq-' + digest.toString('hex');
	if (process.platform === 'win32') return { path: '\\\\.\\pipe\\' + name };
	if (process.platform === 'linux') return { path: '\0' + name };
	// 其他平台无抽象域套接字；端口恰好已用时也拒绝接管。
	return { host: '127.0.0.1', port: 16384 + digest.readUInt16BE() % 32768, exclusive: true };
}

function acquire(id, onLost) {
	if (!/^[1-9]\d{0,15}$/.test(id)) throw new Error('未能确认 SnowLuma 登录的 QQ 号，已阻止接管。');
	return new Promise((resolve, reject) => {
		const server = createServer(socket => socket.destroy());
		let held = false;
		const release = () => {
			if (!held) return;
			held = false;
			server.close();
		};
		server.on('error', () => {
			if (held) {
				release();
				onLost();
			} else {
				reject(new Error('该 QQ 账号已被其他 Plus 占用，或无法取得独占锁。请检查其他实例并重新开启 QQ 接入。'));
			}
		});
		server.on('close', () => {
			if (held) { held = false; onLost(); }
		});
		server.listen(lockAddress(id), () => {
			held = true;
			server.unref();
			resolve(release);
		});
	});
}

export function plusQq(ctx) {
	let watching = false;
	return {
		watch(block) {
			try {
				// Cordis 同步通知，早于新插件的 apply，监听器随本插件卸载。
				const off = ctx.on('internal/plugin', fiber => {
					if (fiber.uid !== null && (fiber.runtime?.name === OLD || fiber.entry?.options?.name === OLD)) block(CONFLICT);
				}, { global: true });
				watching = typeof off === 'function';
			} catch { watching = false; }
		},
		check() {
			let conflict;
			try { conflict = hasOldFish(ctx); } catch { throw new Error(UNKNOWN); }
			if (conflict) throw new Error(CONFLICT);
			if (!watching) throw new Error(UNKNOWN);
		},
		acquire
	};
}
