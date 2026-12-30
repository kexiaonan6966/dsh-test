// 设置面板「记忆 → 知识 Wiki」。每次只取同一人物、同一聊天的一页资料。
window.__ModuleLoader__.load({
	id: "dsh-fish-soul-plus",
	chunk: "client.wiki.js",
	factory: (require) => {
		const react = require("react");
		const FILTERS = {
			all: "全部有效", unfiled: "待整理", verified: "已核实", open: "待跟进",
			overdue: "已逾期", closed: "已结案", archived: "已归档"
		};
		const STATES = { "": "普通记录", planned: "计划中", ongoing: "进行中", completed: "已完成", cancelled: "已取消" };
		const ACTIONS = { topic: "调整主题", verify: "核实事实", unverify: "撤销核实", archive: "归档", restore: "恢复" };
		const DEFAULT_QUERY = { q: "", topic: "", filter: "all", page: 1 };
		const REMINDER_NOTE = "关联的未发送提醒会一并撤销，之后恢复记忆或重开事件也不会恢复提醒。";

		// 角色时区是固定的 UTC+8。只改状态时保留原本的秒和毫秒。
		function inputTime(ms) {
			if (!Number.isFinite(ms)) return "";
			const date = new Date(ms + 8 * 3600_000);
			return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 16) : "";
		}
		const time = ms => inputTime(ms).replace("T", " ");
		function eventDue(item, edit) {
			if (!edit.eventState || !edit.date) return null;
			if (edit.date === inputTime(item.dueAt)) return item.dueAt;
			const value = Date.parse(edit.date + ":00+08:00");
			return value >= 0 && value < 253402272000000 && inputTime(value) === edit.date ? value : NaN;
		}

		function useWiki(api, path) {
			const [data, setData] = react.useState(null);
			const [revision, setRevision] = react.useState(0);
			react.useEffect(() => {
				if (!path) return;
				let active = true;
				api("GET", path).catch(() => null).then(result => {
					if (active) setData({ path, revision, result: result ?? { ok: false, error: "连接失败，请重试" } });
				});
				return () => { active = false; };
			}, [api, path, revision]);
			// 切换人物和聊天的当次渲染就隐藏旧页，慢响应也不覆盖当前请求。
			const current = path && data?.path === path && data.revision === revision;
			return [current ? data.result : null, () => setRevision(n => n + 1)];
		}

		function source(ui, m, setDraft, busy) {
			const { h } = ui;
			const history = m.history ?? [];
			const versions = m.versions ?? [];
			return h("details", { className: "fp-wiki-source" },
				h("summary", null, "来源与历史", versions.length > 0 && " · 含旧版"),
				h("div", null,
					h("p", null, "记录于 " + time(m.createdAt) + (m.evidence ? " · " + m.evidence : "")),
					m.verifiedAt != null && h("p", null, "核实于 " + time(m.verifiedAt)),
					history.length > 0 && h("ol", null, ...history.map((it, i) =>
						h("li", { key: i }, time(it.at), " · ", it.action === "event"
							? "改为" + STATES[it.eventState] + (it.dueAt != null ? "，计划 " + time(it.dueAt) : "")
							: ACTIONS[it.action]))),
					versions.length > 0 && h("section", null, h("b", null, "已被替代的旧版"),
						...versions.map(v => h("p", { key: v.id }, "#" + v.id + " · " + time(v.createdAt),
							v.eventState && " · " + STATES[v.eventState], h("br"), v.content))),
					!m.archived && ui.Button({ disabled: busy,
						onClick: () => setDraft({ id: m.id, action: "revise", content: m.content }) }, "修订正文")));
		}

		function writingForm(ui, item, draft, setDraft, save, busy, inGroup) {
			const { h, Button, Area, Input, Select } = ui;
			const create = draft.action === "create";
			const content = draft.content.trim();
			const valid = content && content.length <= 500 && content !== item?.content;
			const submit = () => valid && !busy && save(item, create
				? { action: "create", content, kind: draft.kind, topic: draft.topic.trim(), visibility: inGroup ? "normal" : draft.visibility }
				: { action: "revise", content });
			const patch = key => e => setDraft({ ...draft, [key]: e.target.value });
			return h("div", { className: "fp-wiki-edit fp-wiki-write" },
				create && h("div", { className: "fp-wiki-controls" },
					Select({ value: draft.kind, disabled: busy, "aria-label": "条目类型", onChange: patch("kind") },
						h("option", { value: "fact" }, "事实"), h("option", { value: "event" }, "事件")),
					Input({ value: draft.topic, list: "fp-wiki-topics", maxLength: 32, disabled: busy, "aria-label": "主题名称",
						placeholder: "主题（可留空）", onChange: patch("topic") }),
					inGroup ? ui.Tag("本群可见", "warning") : Select({
						value: draft.visibility, disabled: busy, "aria-label": "条目可见性", onChange: patch("visibility")
					}, h("option", { value: "private" }, "私密"), h("option", { value: "normal" }, "普通"))),
				Area({ value: draft.content, rows: 3, disabled: busy, autoFocus: true, maxLength: 500, "aria-label": "条目正文",
					placeholder: "记录一件事，保留时间和适用条件。", onChange: patch("content"), onSubmit: submit }),
				h("div", { className: "fp-wiki-row" },
					ui.Muted(draft.content.length + " / 500 字"),
					Button({ disabled: busy || !valid, variant: "primary", onClick: submit }, create ? "保存条目" : "保存修订"),
					Button({ disabled: busy, variant: "ghost", onClick: () => setDraft(null) }, "取消")),
				h("small", null, create
					? draft.kind === "event" ? "保存后可设置进度与计划时间。" : "保存后可核实这条事实。"
					: item.kind === "event" ? "旧版保留在历史中。事件状态、计划时间和提醒会沿用，提醒文案不变。" : "旧版保留在历史中。修订后的事实需要重新核实。"));
		}

		function editor(ui, m, draft, setDraft, save, busy) {
			const { h, Input, Select, Button } = ui;
			const cancel = Button({ variant: "ghost", disabled: busy, onClick: () => setDraft(null) }, "取消");
			if (draft.action === "topic") {
				const topic = draft.topic.trim();
				const submit = () => !busy && topic !== m.topic && save(m, { action: "topic", topic });
				return h("div", { className: "fp-wiki-edit" },
					h("div", { className: "fp-wiki-controls" },
						Input({ value: draft.topic, list: "fp-wiki-topics", disabled: busy, maxLength: 32, "aria-label": "主题名称",
							placeholder: "新建或选择主题", onChange: e => setDraft({ ...draft, topic: e.target.value }),
							onSubmit: submit, onEscape: () => setDraft(null) }),
						Button({ disabled: busy || topic === m.topic, variant: "primary", onClick: submit }, "保存主题"), cancel),
					h("small", null, "同一聊天里的同名主题会放在一起。清空后回到待整理。"));
			}
			const { eventState } = draft;
			const dueAt = eventDue(m, draft);
			const invalid = Number.isNaN(dueAt) || !!(eventState && draft.badDate);
			const unchanged = eventState === m.eventState && dueAt === m.dueAt;
			return h("div", { className: "fp-wiki-edit" },
				h("div", { className: "fp-wiki-controls" },
					Select({ value: eventState, disabled: busy, "aria-label": "事件状态",
						onChange: e => setDraft({ ...draft, eventState: e.target.value }) },
						...Object.entries(STATES).map(([value, label]) => h("option", { key: value, value }, label))),
					eventState && Input({ type: "datetime-local", value: draft.date, disabled: busy, "aria-label": "计划时间（UTC+8，可留空）",
						"aria-invalid": invalid, onChange: e => setDraft({ ...draft, date: e.target.value, badDate: e.target.validity?.badInput }) }),
					Button({ disabled: busy || invalid || (unchanged && (!eventState || m.locked)), variant: "primary",
						onClick: () => save(m, { action: "event", eventState, dueAt }) }, unchanged && eventState && !m.locked ? "确认进度" : "保存进度"), cancel),
				invalid && h("small", { role: "alert" }, "请输入有效的日期与时间，或清空时间。"),
				h("small", null, eventState
					? "计划时间可留空。这里使用 UTC+8，调整时间不会新建或修改提醒。确认后自动整理不会覆盖这条事件，改回普通记录可解除保护。"
					: "普通记录不跟踪进度。改回普通记录会清除计划时间和状态保护，保留原提醒。"));
		}

		function entry(ui, m, { busy, writing, save, draft, setDraft, chooseTopic }) {
			const { h, Tag, Button } = ui;
			const isEvent = m.kind === "event";
			const verified = m.verifiedAt != null;
			const editing = draft?.id === m.id;
			return h("article", { className: "fp-wiki-entry", key: m.id, "aria-label": "记忆 #" + m.id },
				h("div", { className: "fp-wiki-row" },
					h("span", { className: "fp-mid" }, "#" + m.id),
					isEvent ? Tag(m.eventState ? STATES[m.eventState] : "事件记录", m.eventState === "completed" ? "success" : "info")
						: Tag(verified ? "已核实事实" : "事实", verified ? "success" : "outline"),
					m.visibility === "private" && Tag("私密", "warning"),
					m.locked && Tag("已保护", "outline"),
					m.archived && Tag("已归档", "outline"),
					m.topic && h("button", { type: "button", className: "fp-wiki-link", disabled: busy || writing,
						title: "查看同一主题", onClick: () => chooseTopic(m.topic) }, m.topic),
					m.dueAt != null && h("span", { className: "fp-wiki-due", "data-overdue": m.overdue },
						m.overdue ? "已逾期 · " : "计划 ", time(m.dueAt))),
				h("p", null, m.content),
				h("div", { className: "fp-wiki-row" },
					source(ui, m, setDraft, busy || writing),
					writing ? null : m.archived ? Button({ disabled: busy, onClick: () => save(m, { action: "restore" }) }, "恢复")
						: h("div", { className: "fp-wiki-actions" },
							Button({ variant: "ghost", disabled: busy,
								onClick: () => setDraft({ id: m.id, action: "topic", topic: m.topic }) }, m.topic ? "改主题" : "设置主题"),
							isEvent ? Button({ disabled: busy,
								onClick: () => setDraft({ id: m.id, action: "event", eventState: m.eventState, date: inputTime(m.dueAt) }) }, "更新进度")
								: Button({ disabled: busy, onClick: () => save(m, { action: verified ? "unverify" : "verify" }) }, verified ? "撤销核实" : "核实事实"),
							Button({ variant: "ghost", disabled: busy, onClick: () => save(m, { action: "archive" }) }, "归档"))),
				editing && !m.archived && (writing ? writingForm(ui, m, draft, setDraft, save, busy)
					: editor(ui, m, draft, setDraft, save, busy)));
		}

		function WikiPane({ api, notify, ui, goSetting }) {
			const { h, Icon, Group, Input, Select, Button, Empty, Notice, Skeleton } = ui;
			const [confirm, confirmNode] = ui.useConfirm();
			const [catalog, refreshCatalog] = useWiki(api, "/wiki");
			const [who, setWho] = react.useState("");
			const [chat, setChat] = react.useState("");
			const [search, setSearch] = react.useState("");
			const [query, setQuery] = react.useState(DEFAULT_QUERY);
			const [draft, changeDraft] = react.useState(null);
			const [pending, setBusy] = react.useState(false);
			const [error, setError] = react.useState(null);
			const writing = draft?.action === "create" || draft?.action === "revise";
			const busy = pending || writing;
			const saving = react.useRef(false);
			const scopes = catalog?.scopes ?? [];
			const people = new Map(scopes.map(s => [s.ownerId, s.displayName || s.ownerId]));
			const ownerId = who || scopes[0]?.ownerId;
			const chats = scopes.filter(s => s.ownerId === ownerId);
			const { channelId, inGroup } = (chat ? chats.find(s => s.channelId === chat) : chats[0]) ?? {};
			const path = channelId ? "/wiki?" + new URLSearchParams({ ownerId, channelId, ...query }) : "";
			const [page, reload] = useWiki(api, path);
			const loading = () => Skeleton({ variant: "group", rows: 4 });
			if (!catalog) return loading();
			if (!catalog.ok) return Notice({ title: "读取聊天列表失败", desc: catalog.error, onRetry: refreshCatalog });
			if (!scopes.length) return Group({ title: "长期知识与事件" }, Empty({
				icon: "book", title: "还没有可以整理的记忆",
				desc: "聊天中记下的事实和事件会出现在这里。其他类型请到记忆内容里查看。",
				action: [Button({ onClick: refreshCatalog }, "刷新"), Button({ onClick: () => goSetting("memories") }, "查看记忆内容")]
			}));
			if (!channelId) return Empty({
				icon: "book", title: "这段聊天里已没有可整理的记忆",
				action: Button({ onClick: () => { setWho(""); setChat(""); reset(); } }, "返回聊天列表")
			});

			function setDraft(value) {
				setError(null);
				changeDraft(value);
			}
			function update(changes) {
				setDraft(null);
				setQuery({ ...query, page: 1, ...changes });
			}
			function reset() {
				setSearch("");
				update(DEFAULT_QUERY);
			}
			function chooseTopic(topic) {
				update({ topic, filter: topic && query.filter === "unfiled" ? "all" : query.filter });
			}
			function refresh() {
				setDraft(null);
				reload();
			}
			async function save(item, change) {
				if (saving.current) return;
				saving.current = true;
				setBusy(true);
				try {
					const archive = change.action === "archive";
					const closing = ["completed", "cancelled"].includes(change.eventState) && item.eventState !== change.eventState;
					if ((archive || closing) && !await confirm({
						title: archive ? "归档记忆 #" + item.id + "？" : "将事件 #" + item.id + " 标为" + STATES[change.eventState] + "？",
						description: (archive ? "归档后不再召回，可在已归档中恢复。" : "") + REMINDER_NOTE,
						confirmLabel: archive ? "归档" : "确认更改"
					})) return;
					const target = item ? { id: item.id, revision: item.revision } : {};
					const result = await api("POST", "/wiki", { ownerId, channelId, ...target, ...change });
					if (!result?.ok) {
						setError({ id: item?.id, message: result?.error || "操作失败，稍后再试" });
						return;
					}
					if (change.action === "create" || change.action === "revise") {
						// 新版有独立编号，旧的正文、状态或主题筛选可能会隐藏它。
						const q = result.id ? "#" + result.id : "";
						setSearch(q);
						update({ ...DEFAULT_QUERY, q });
					}
					notify(({ create: "条目已添加", revise: "已保存修订", topic: "主题已更新", verify: "事实已核实", unverify: "已撤销核实", event: "事件进度已更新",
						archive: "已归档", restore: "已恢复记忆" })[change.action], { tone: "success" });
					refresh();
				} catch {
					setError({ id: item?.id, message: "连接失败，请刷新后确认最新状态。" });
				} finally {
					saving.current = false;
					setBusy(false);
				}
			}

			const names = new Set();
			const duplicates = new Set();
			for (const name of people.values()) {
				if (names.has(name)) duplicates.add(name);
				names.add(name);
			}
			const platforms = { private: "QQ 私聊", group: "QQ 群", bili: "B站私信", douyin: "抖音私信", "douyin-group": "抖音群" };
			const submit = () => update({ q: search.trim() });
			const tools = h("div", { className: "fp-wiki-row" },
				Button({ disabled: busy || !page?.ok || typeof inGroup !== "boolean", variant: "primary",
					onClick: () => setDraft({ action: "create", kind: "fact", topic: query.topic, content: "", visibility: inGroup ? "normal" : "private" }) }, "新建条目"),
				ui.IconButton("refresh", "刷新知识 Wiki", () => {
					// 人物顺序可能因为新消息而变化，保留原本的搜索范围。
					setWho(ownerId);
					setChat(channelId);
					refresh();
					refreshCatalog();
				}, { disabled: busy }));
			const header = Group({ title: "长期知识与事件", aside: tools },
				h("div", { className: "fp-wiki-scopes" },
					Select({ value: ownerId, disabled: busy, "aria-label": "人物", onChange: e => {
						setWho(e.target.value); setChat(""); reset();
					} }, ...Array.from(people, ([id, name]) =>
						h("option", { key: id, value: id }, duplicates.has(name) ? name + " · " + id : name))),
					Select({ value: channelId, disabled: busy, "aria-label": "聊天", onChange: e => {
						setWho(ownerId); setChat(e.target.value); reset();
					} }, ...chats.map(({ channelId: id }) => {
						const [kind, ...rest] = id.split(":");
						return h("option", { key: id, value: id }, platforms[kind] ? platforms[kind] + " · " + rest.join(":") : id);
					})),
					h("div", { className: "fp-wiki-search" },
						Input({ type: "search", value: search, disabled: busy, placeholder: "搜索主题、正文或编号", "aria-label": "搜索主题、正文或编号",
							maxLength: 100, onChange: e => setSearch(e.target.value), onSubmit: submit }),
						Button({ disabled: busy, onClick: submit }, Icon("search", 14), "搜索"))),
				h("p", { className: "fp-wiki-hint" }, "每个聊天单独整理。核实后的事实和手动设置进度的事件不会被自动整理覆盖。时间按 UTC+8 显示。"),
				draft?.action === "create" && writingForm(ui, null, draft, setDraft, save, pending, inGroup),
				draft?.action === "create" && error && Notice({ title: "未保存条目", desc: error.message }));
			function results() {
				if (!page) return loading();
				if (!page.ok) return Notice({ title: "读取知识 Wiki 失败", desc: page.error, onRetry: refresh });
				const { topics, counts, items, pages, total } = page;
				const choices = [{ topic: "" }, ...topics];
				const pageTo = (n, e) => {
					e.currentTarget.closest?.(".fp-wiki")?.scrollIntoView?.({ block: "start" });
					update({ page: n });
				};
				const filter = h("div", { className: "fp-wiki-filters", role: "group", "aria-label": "筛选记忆" },
					...Object.entries(FILTERS).map(([key, name]) => h("button", { type: "button", key, disabled: busy,
						"aria-pressed": key === query.filter, "data-filter": key, onClick: () => update({
							filter: key, topic: key === "unfiled" ? "" : query.topic
						}) }, name, !(key === "unfiled" && query.topic) && h("span", null, counts[key]))));
				const directory = h("nav", { className: "fp-wiki-topics", "aria-label": "主题目录" },
					h("strong", null, Icon("book", 16), "主题目录"),
					...choices.map(({ topic, count }) => h("button", { type: "button", key: topic, disabled: busy,
						"aria-pressed": query.topic === topic, onClick: () => chooseTopic(topic)
					}, h("span", null, topic || "全部主题"), count != null && h("small", null, count))),
					!topics.length && h("p", null, "给记忆设置主题后，就能在这里按主题查阅。"));
				const title = query.topic || (query.filter === "unfiled" ? "未设置主题" : "全部主题");
				const status = h("div", { className: "fp-wiki-row", role: "status" },
					h("b", null, title), query.q && h("span", null, "含“" + query.q + "”"),
					h("span", null, "共 " + total + " 条"),
					(query.q || query.topic || query.filter !== "all") && Button({ variant: "ghost", disabled: busy, onClick: reset }, "清除筛选"));
				return Group({ className: "fp-wiki-library" },
					filter,
					h("div", { className: "fp-wiki-grid" }, directory,
						h("div", { className: "fp-wiki-results" },
							h("div", { className: "fp-wiki-compact" },
								Select({ value: query.topic, disabled: busy, "aria-label": "查阅主题", onChange: e => chooseTopic(e.target.value) },
									...choices.map(({ topic, count }) => h("option", { key: topic, value: topic },
										topic ? topic + " · " + count : "全部主题")))),
							status,
							(draft?.action === "topic" || draft?.action === "create") && h("datalist", { id: "fp-wiki-topics" },
								...topics.map(({ topic }) => h("option", { key: topic, value: topic }))),
							!items.length && Empty({ icon: "search", title: "没有符合条件的记忆", desc: "试试其他主题或筛选条件。" }),
							...items.map(m => h(react.Fragment, { key: m.id },
								entry(ui, m, { save, busy: pending, writing, draft, setDraft, chooseTopic }),
								error?.id === m.id && Notice({ title: "未保存更改", desc: error.message, onRetry: refresh, retryLabel: "重新读取" }))),
							pages > 1 && h("div", { className: "fs-pag-bar" },
								Button({ disabled: busy || page.page <= 1, onClick: e => pageTo(page.page - 1, e) }, "上一页"),
								h("span", null, "第 " + page.page + " / " + pages + " 页"),
								Button({ disabled: busy || page.page >= pages, onClick: e => pageTo(page.page + 1, e) }, "下一页")))));
			}
			return h("div", { className: "fp-wiki fp-memories" }, header, results(), confirmNode);
		}

		return { WikiPane };
	}
});
