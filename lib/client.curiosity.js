// 日常 → 好奇心与阅历。分数只能查看，点兴趣只筛本页，不会替她指定下一次搜索。
window.__ModuleLoader__.load({
	id: "dsh-fish-soul-plus",
	chunk: "client.curiosity.js",
	factory: (require) => {
		const react = require("react");
		const STATUS = { open: "在惦记", paused: "暂时放下", answered: "有了头绪" };
		const VIDEO = {
			bili: /^https:\/\/www\.bilibili\.com\/video\/BV[a-z0-9]{10}\/?$/i,
			douyin: /^https:\/\/www\.douyin\.com\/video\/\d{5,24}\/?$/
		};

		function sourceList(h, sources) {
			if (!sources?.length) return null;
			return h("details", { className: "fp-curiosity-source" },
				h("summary", null, "视频来源 · " + sources.length),
				sources.map(({ platform, title, url }, i) => {
					const label = (platform === "bili" ? "B站" : "抖音") + " · " + (title || "未命名视频");
					return h("div", { key: i }, VIDEO[platform]?.test?.(url)
						? h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, label)
						: label);
				}));
		}

		function roleTime(ms) {
			const date = new Date(ms + 8 * 3600_000);
			return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 16).replace("T", " ") : "";
		}

		function CuriosityPane({ api, notify, ui, goSetting }) {
			const { h, Button, Group, Tag, Row, Switch, Muted, Empty } = ui;
			const [confirm, confirmNode] = ui.useConfirm();
			const [data, setData] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const [filter, setFilter] = react.useState("");
			const [expanded, setExpanded] = react.useState({});
			const seq = react.useRef(0);

			async function update(body, message) {
				const current = ++seq.current;
				setBusy(true);
				const result = await api(body ? "POST" : "GET", "/curiosity", body).catch(() => null);
				if (seq.current !== current) return;
				setBusy(false);
				if (!result?.ok) {
					const error = result?.error || "连接失败，请重试";
					if (data?.ok) notify(error, { tone: "error" });
					else setData({ ok: false, error });
					return;
				}
				setData(result);
				if (filter && !result.interests.some(x => x.topic === filter)) setFilter("");
				if (message) notify(message, { tone: "success" });
			}
			react.useEffect(() => {
				void update();
				return () => { seq.current++; };
			}, [api]);
			if (!data || (!data.ok && busy)) return ui.Skeleton({ variant: "group", rows: 4 });
			if (!data.ok) return ui.Notice({ title: "暂时读不到探索记录", desc: data.error, onRetry: () => update() });

			async function forget({ id, topic }) {
				if (!await confirm({
					title: "忘记「" + topic + "」？",
					description: "会删除这个主题下的疑问和所有阅历摘录，无法撤销。原有的观看记录和感受会保留。",
					danger: true, confirmLabel: "忘记整个主题"
				})) return;
				return update({ action: "forget", id }, "已忘记这个主题");
			}

			function entry(x, question) {
				const paused = x.status === "paused";
				const status = question && Tag(STATUS[x.status], paused ? "outline" : x.status === "answered" ? "success" : "info");
				return h("article", { key: x.id, className: "fs-read-item" },
					h("div", { className: "fs-read-foot" }, status, h("strong", null, x.topic),
						h("time", { title: "飞鱼时间（UTC+8）" }, roleTime(x.updatedAt))),
					h("div", { className: "fs-read-text" }, question ? x.question : x.text),
					question && Muted("好奇度 " + x.score + " / 100 · 已探索 " + x.attempts + " 次"),
					h("div", { className: "fs-read-foot" }, sourceList(h, x.sources),
						h("span", { className: "fs-read-actions" },
							question && (paused || x.status === "open") && Button({
								disabled: busy,
								onClick: () => update({ action: paused ? "resume" : "pause", id: x.id }, paused ? "已恢复这个问题" : "已暂时放下")
							}, paused ? "恢复问题" : "先放下"),
							Button({ variant: "ghost", disabled: busy, onClick: () => forget(x) }, "忘记主题"))));
			}
			function list(key, title, empty) {
				const rows = data[key].filter(x => !filter || x.topic === filter);
				const question = key === "questions";
				return Group({ title, aside: Tag(String(rows.length), "outline") },
					!question && Muted("摘自视频原文，未经核实。她只会在主人私聊里提起这些见闻。"),
					rows.length === 0 ? Empty(filter ? "这个主题还没有记录" : empty)
						: (expanded[key] ? rows : rows.slice(0, 4)).map(x => entry(x, question)),
					rows.length > 4 && Button({ variant: "ghost", onClick: () => setExpanded({ ...expanded, [key]: !expanded[key] }) },
						expanded[key] ? "收起" : "查看全部 " + rows.length + " 条"));
			}
			return h(react.Fragment, null,
				Group({ title: "自主探索", className: "fp-curiosity-options",
					aside: h("span", { className: "fs-ctl" },
						["bili", "douyin"].map(key => Button({ key, variant: "ghost", onClick: () => goSetting(key) }, key === "bili" ? "B站设置" : "抖音设置")),
						Button({ disabled: busy, onClick: () => update() }, "刷新")) },
					Row({ title: "从自己刷到的视频里发现问题", hint: data.searchHint,
						desc: "她会在空闲刷 B站时优先追查感兴趣的问题，沿用原有搜索额度。你指定的搜索词始终优先。" },
						h(Switch, { label: "自主探索", checked: data.enabled, disabled: busy,
							onChange: enabled => update({ action: "settings", enabled }, enabled ? "已开启自主探索" : "已暂停自主探索") })),
					data.interests.length > 0 ? h("div", { className: "fp-curiosity-interests" },
						Muted("最近的兴趣 · 点击筛选"),
						data.interests.map(({ topic, score }) => h("button", {
							key: topic, type: "button", "aria-pressed": topic === filter, title: "兴趣度 " + score + " / 100",
							onClick: () => setFilter(topic === filter ? "" : topic)
						}, topic, h("span", null, score),
						h("i", { "aria-hidden": true, style: { width: score + "%" } }))),
						filter && Button({ variant: "ghost", onClick: () => setFilter("") }, "显示全部")) : null),
				!data.questions.length && !data.experiences.length ? Group({},
					Empty({ title: "还没有探索记录", icon: "book",
						desc: data.enabled ? "等她自己刷到感兴趣的内容，就可能留下第一个问号。" : "重新开启后，她可以在刷视频时积累见闻。" }))
					: h("div", { className: "fp-curiosity-lists" },
						list("questions", "想弄明白的事", "暂时没有想追问的事"),
						list("experiences", "阅历摘录", "还没有留下见闻")),
				confirmNode);
		}
		return { CuriosityPane };
	}
});
