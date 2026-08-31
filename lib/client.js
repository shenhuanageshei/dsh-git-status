// dsh-git-status client half：会话头分支徽标（交互）+ 输入区 git 环境行（ambient）。
// 零构建产物（本环境无 tsdown/esbuild）：手写 CJS，与 task-status 的
// lib/client.js 编译产物同构（__ModuleLoader__ 包装 + require 外部化）。
//
// 挂载（官方 slot 系统，零官方改动）：
// - conversation.session.header.actions -> BranchBadge（order 5，唯一交互入口）
// - conversation.composer.dock          -> GitStatusLine（order 10，与官方
//   StatsLine 同槽并列的 ambient readout；悬停 Tooltip，无点击控件）
//
// 数据：useGitStatus 轮询 Node half 的 /status 路由（2s 起步、慢仓自适应
// 退避至 8s、页面隐藏暂停）；分支菜单打开时拉 /branches；切换走 POST /switch。
window.__ModuleLoader__.load({
	id: "dsh-git-status",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let primitives = {};
		try {
			primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		} catch (e) {
			/* Tooltip 原语缺席时降级为 title 属性 */
		}
		var Tooltip = primitives.Tooltip;
		var h = react.createElement;
		var NS = "git-status";
		var STATUS_PATH = "/plugins/dsh-git-status/status";
		var BRANCHES_PATH = "/plugins/dsh-git-status/branches";
		var SWITCH_PATH = "/plugins/dsh-git-status/switch";
		var POLL_MS = 2000;
		var POLL_MAX_MS = 8000;
		var POLL_SLOW_MS = 800;
		var MENU_W = 288;

		var zh = {
			"menu.search": "搜索分支…",
			"menu.local": "本地",
			"menu.remote": "远程",
			"menu.none": "没有匹配的分支",
			"menu.newName": "新分支名",
			"menu.newStart": "起点（可空）",
			"menu.create": "创建",
			"menu.cancel": "取消",
			"menu.confirm": "agent 正在运行，仍要切换到 {ref}？",
			"menu.confirmYes": "仍要切换",
			"menu.busy": "切换中…",
			"menu.nogit": "不可用：非 git 仓库",
			"tip.cwd": "目录",
			"tip.repo": "主仓",
			"tip.head": "HEAD",
			"tip.upstream": "上游",
			"tip.noUpstream": "无上游跟踪分支",
			"tip.worktrees": "worktrees"
		};
		var en = {
			"menu.search": "Search branches…",
			"menu.local": "Local",
			"menu.remote": "Remote",
			"menu.none": "No matching branches",
			"menu.newName": "New branch name",
			"menu.newStart": "Start point (optional)",
			"menu.create": "Create",
			"menu.cancel": "Cancel",
			"menu.confirm": "Agent is running — switch to {ref} anyway?",
			"menu.confirmYes": "Switch anyway",
			"menu.busy": "Switching…",
			"menu.nogit": "Unavailable: not a git repository",
			"tip.cwd": "Directory",
			"tip.repo": "Main repository",
			"tip.head": "HEAD",
			"tip.upstream": "Upstream",
			"tip.noUpstream": "No upstream tracking branch",
			"tip.worktrees": "worktrees"
		};

		var fallbackT = function (key) { return key; };
		var tOf = function (props) {
			return typeof props.t === "function" ? props.t : fallbackT;
		};

		/**
		 * 会话级共享状态轮询 store：同一 sessionId 全页只跑一个轮询循环
		 * （徽标与环境行两组件共享，避免双份 git spawn）。2s 起步；单次耗时
		 * >800ms 翻倍退避（上限 8s）；页面隐藏暂停；404（会话消失）置
		 * {git:false}；瞬态失败（git:false 且带 error）保持上一帧（设计 §8）。
		 * 最后一个订阅者卸载即停循环。
		 */
		var sharedStore = null;
		function createStatusStore(sessionId) {
			var listeners = new Set();
			var snap = null;
			var timer = null;
			var alive = true;
			var interval = POLL_MS;
			var setSnap = function (v) {
				snap = v;
				listeners.forEach(function (l) {
					l();
				});
			};
			var tick = function () {
				if (!alive || !sessionId) return;
				if (document.visibilityState === "hidden") {
					timer = setTimeout(tick, 1000);
					return;
				}
				var t0 = Date.now();
				var finished = false;
				var finish = function () {
					if (finished || !alive) return;
					finished = true;
					var dt = Date.now() - t0;
					interval =
						dt > POLL_SLOW_MS
							? Math.min(interval * 2, POLL_MAX_MS)
							: Math.max(POLL_MS, Math.floor(interval / 2));
					timer = setTimeout(tick, interval);
				};
				fetch(STATUS_PATH + "?session=" + encodeURIComponent(sessionId), {
					headers: { accept: "application/json" }
				})
					.then(function (res) {
						if (res.status === 404) return { __404: true };
						if (!res.ok) return null;
						return res.json();
					})
					.then(function (data) {
						if (!alive || data === null) return;
						if (data.__404 === true) {
							setSnap({ git: false });
						} else if (data.git === false && data.error !== undefined) {
							/* 瞬态失败（git 超时等）：保持上一帧，下轮重试 */
						} else {
							setSnap(data);
						}
					})
					.catch(function () {
						/* 瞬态网络错误：保持上一帧，下轮重试 */
					})
					.then(finish);
			};
			void tick();
			var onVis = function () {
				if (document.visibilityState === "visible" && alive) {
					if (timer !== null) clearTimeout(timer);
					void tick();
				}
			};
			document.addEventListener("visibilitychange", onVis);
			var stop = function () {
				alive = false;
				if (timer !== null) clearTimeout(timer);
				document.removeEventListener("visibilitychange", onVis);
			};
			var store = {
				sessionId: sessionId,
				subscribe: function (l) {
					listeners.add(l);
					return function () {
						listeners.delete(l);
						if (listeners.size === 0) {
							stop();
							if (sharedStore === store) sharedStore = null;
						}
					};
				},
				getSnap: function () {
					return snap;
				},
				refresh: function () {
					if (timer !== null) clearTimeout(timer);
					if (alive) void tick();
				}
			};
			return store;
		}

		/** 会话级快照 hook：多组件共享同一 store；返回 [快照, refresh]。 */
		function useGitStatus(sessionId) {
			var storeRef = react.useRef(null);
			if (
				storeRef.current === null ||
				storeRef.current.sessionId !== sessionId
			) {
				if (sharedStore !== null && sharedStore.sessionId === sessionId) {
					storeRef.current = sharedStore;
				} else {
					storeRef.current = createStatusStore(sessionId);
					sharedStore = storeRef.current;
				}
			}
			var store = storeRef.current;
			var snap = react.useSyncExternalStore(
				store.subscribe,
				store.getSnap
			);
			return [snap, store.refresh];
		}

		/**
		 * 环境行分段（视觉层级，区别于全灰的官方统计行）：
		 * 分支段 label-primary + 品牌蓝 ⎇；脏区段琥珀；worktree 段紫（对齐官方
		 * ContextMeter 的工具色 #a78bfa）；HEAD 段保持弱灰。每段返回 span 数组，
		 * 容器 flex gap 拉开呼吸感。
		 */
		function lineSegments(snap) {
			var segs = [];
			var seg = function (children, color, extra) {
				segs.push(
					h(
						"span",
						{
							style: Object.assign(
								{
									display: "inline-flex",
									alignItems: "center",
									gap: 5,
									color: color
								},
								extra || {}
							)
						},
						children
					)
				);
			};
			var txt = function (s, style) {
				return h("span", { style: style || {} }, s);
			};
			// 分支段：⎇ 品牌蓝 + 分支名 primary 加粗 + ahead/behind secondary。
			var branchChildren = [
				txt(
					snap.worktree && snap.worktree.linked ? "⧉" : "⎇",
					{ color: "var(--dsw-static-blue-450)", fontWeight: 500 }
				)
			];
			var branchLabel =
				snap.detached === true
					? "@" + (snap.head && snap.head.short ? snap.head.short : "detached")
					: snap.branch;
			branchChildren.push(
					txt(branchLabel || "?", { color: "var(--dsw-alias-label-primary)", fontWeight: 500 })
				);
			if (snap.detached !== true && snap.upstream && (snap.ahead > 0 || snap.behind > 0)) {
				branchChildren.push(
					txt("↑" + snap.ahead + " ↓" + snap.behind, {
						color: "var(--dsw-alias-label-secondary)"
					})
				);
			}
			seg(branchChildren, "inherit");
			// 脏区段（琥珀）：有未提交内容才出现。
			var dirtyParts = [];
			if (snap.staged > 0) dirtyParts.push("+" + snap.staged);
			if (snap.unstaged > 0) dirtyParts.push("~" + snap.unstaged);
			if (snap.untracked > 0) dirtyParts.push("?" + snap.untracked);
			if (dirtyParts.length > 0) {
				seg(
					dirtyParts.map(function (p) {
						return txt(p);
					}),
					"var(--dsw-static-amber-500)"
				);
			}
			// worktree 段（紫，对齐官方 ContextMeter 工具色）。
			if (snap.worktree && snap.worktree.linked && snap.worktree.name) {
				seg([txt("wt:" + snap.worktree.name)], "#a78bfa");
			}
			// HEAD 段（弱灰，最不重要）。
			if (snap.head && snap.head.short) {
				seg(
					[txt(snap.head.short + (snap.head.time ? " " + snap.head.time : ""))],
					"var(--dsw-alias-label-tertiary)"
				);
			}
			return segs;
		}

		/** 悬停详情文案（Tooltip label；多行 \n 拼接）。 */
		function tipText(snap, t) {
			var lines = [];
			if (snap.cwd) lines.push(t("tip.cwd") + ": " + snap.cwd);
			if (snap.worktree && snap.worktree.linked && snap.worktree.mainPath) {
				lines.push(t("tip.repo") + ": " + snap.worktree.mainPath);
			}
			if (snap.head) {
				lines.push(
					t("tip.head") +
						": " +
						snap.head.short +
						(snap.head.subject ? " " + snap.head.subject : "") +
						(snap.head.time ? " (" + snap.head.time + ")" : "")
				);
			}
			if (snap.upstream) {
				lines.push(t("tip.upstream") + ": " + snap.upstream + " ↑" + snap.ahead + " ↓" + snap.behind);
			} else if (snap.detached !== true) {
				lines.push(t("tip.noUpstream"));
			}
			var wts = snap.worktree && snap.worktree.list;
			if (Array.isArray(wts) && wts.length > 1) {
				lines.push(t("tip.worktrees") + ":");
				for (var i = 0; i < wts.length; i++) {
					var w = wts[i];
					lines.push(
						"  " +
							w.path +
							(w.branch ? " [" + w.branch + "]" : w.detached ? " [detached]" : "") +
							(w.current ? " ←" : "")
					);
				}
			}
			return lines.join("\n");
		}

		/**
		 * A 环境行（conversation.composer.dock）：与官方 StatsLine 同槽并列的
		 * ambient readout——纯悬停详情，无点击控件（符合槽位契约）。
		 */
		function GitStatusLine(props) {
			var t = tOf(props);
			var sessionId = props.sessionId || (props.session && props.session.sessionId);
			var poll = useGitStatus(sessionId);
			var snap = poll[0];
			if (snap === null || snap.git !== true) return null;
			var segs = lineSegments(snap);
			var tip = tipText(snap, t);
			var span = h(
				"span",
				{
					"data-git-status-line": "",
					style: {
						display: "inline-flex",
						alignItems: "center",
						gap: 14,
						fontSize: 13,
						lineHeight: "22px",
						whiteSpace: "nowrap",
						overflow: "hidden",
						textOverflow: "ellipsis",
						maxWidth: "100%",
						minWidth: 0
					}
				},
				segs
			);
			if (typeof Tooltip === "function") {
				return h(
					Tooltip,
					{ label: tip, side: "top", delayMs: 300 },
					span
				);
			}
			return h("span", { title: tip }, span);
		}

		var inputStyle = {
			height: 28,
			boxSizing: "border-box",
			borderRadius: 6,
			border: "1px solid var(--dsw-alias-border-l2)",
			background: "var(--dsw-alias-interactive-bg-hover)",
			color: "var(--dsw-alias-label-primary)",
			fontSize: 12,
			padding: "0 8px",
			outline: "none"
		};
		var sectionLabelStyle = {
			display: "flex",
			alignItems: "center",
			gap: 4,
			height: 24,
			padding: "0 10px",
			fontSize: 11,
			lineHeight: "16px",
			color: "var(--dsw-alias-label-caption)",
			userSelect: "none"
		};

		/**
		 * 分支菜单 popover：搜索 / 本地列表 / 远程折叠 / 新建分支；
		 * running 二次确认；切换中禁用；错误区回显 git stderr 首行。
		 */
		function BranchMenu(props) {
			var t = tOf(props);
			var sessionId = props.sessionId;
			var running = props.running;
			var close = props.close;
			var onSwitched = props.onSwitched;
			var listState = react.useState(null);
			var list = listState[0];
			var setList = listState[1];
			var queryState = react.useState("");
			var query = queryState[0];
			var setQuery = queryState[1];
			var remoteOpenState = react.useState(false);
			var remoteOpen = remoteOpenState[0];
			var setRemoteOpen = remoteOpenState[1];
			var busyState = react.useState(false);
			var busy = busyState[0];
			var setBusy = busyState[1];
			var errorState = react.useState(null);
			var error = errorState[0];
			var setError = errorState[1];
			var confirmState = react.useState(null);
			var confirmRef = confirmState[0];
			var setConfirmRef = confirmState[1];
			var newNameState = react.useState("");
			var newName = newNameState[0];
			var setNewName = newNameState[1];
			var newStartState = react.useState("");
			var newStart = newStartState[0];
			var setNewStart = newStartState[1];
			var busyRef = react.useRef(false);
			var menuRef = react.useRef(null);
			// 菜单位置（初始 = 打开时按钮 rect；滚动/resize 时跟随重算）
			var posState = react.useState(props.btnRect);
			var pos = posState[0];
			var setPos = posState[1];

			react.useEffect(
				function () {
					var alive = true;
					fetch(BRANCHES_PATH + "?session=" + encodeURIComponent(sessionId), {
						headers: { accept: "application/json" }
					})
						.then(function (res) {
							if (res.ok) return res.json();
							return { __httpError: res.status };
						})
						.then(function (data) {
							if (!alive) return;
							if (data && data.git === true) setList(data);
							else if (data && data.__httpError !== undefined)
								setError("HTTP " + data.__httpError);
							else setError(t("menu.nogit"));
						})
						.catch(function (e) {
							if (alive) setError(String((e && e.message) || e));
						});
					return function () {
						alive = false;
					};
				},
				[sessionId]
			);

			react.useEffect(
				function () {
					var onDown = function (e) {
						var target = e.target;
						if (menuRef.current && menuRef.current.contains(target)) return;
						if (props.btnRef && props.btnRef.current && props.btnRef.current.contains(target)) return;
						close();
					};
					var onKey = function (e) {
						if (e.key === "Escape") close();
					};
					// 滚动不关菜单：跟随按钮重定位（rAF 节流；位置没变不重渲）。
					// 只有按钮滚出视口（fixed 菜单挂在看不见的锚上没意义）才关闭。
					var raf = null;
					var reposition = function () {
						if (raf !== null) return;
						raf = requestAnimationFrame(function () {
							raf = null;
							var btn = props.btnRef && props.btnRef.current;
							if (!btn || !btn.isConnected) {
								close();
								return;
							}
							var r = btn.getBoundingClientRect();
							if (r.bottom < 0 || r.top > window.innerHeight) {
								close();
								return;
							}
							setPos(function (prev) {
								if (
									prev &&
									prev.left === r.left &&
									prev.bottom === r.bottom
								) {
									return prev;
								}
								return r;
							});
						});
					};
					document.addEventListener("mousedown", onDown);
					document.addEventListener("keydown", onKey);
					window.addEventListener("scroll", reposition, true);
					window.addEventListener("resize", reposition);
					return function () {
						if (raf !== null) cancelAnimationFrame(raf);
						document.removeEventListener("mousedown", onDown);
						document.removeEventListener("keydown", onKey);
						window.removeEventListener("scroll", reposition, true);
						window.removeEventListener("resize", reposition);
					};
				},
				[]
			);

			var postSwitch = function (payload) {
				if (busyRef.current) return;
				busyRef.current = true;
				setBusy(true);
				setError(null);
				fetch(SWITCH_PATH, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(Object.assign({ session: sessionId }, payload))
				})
					.then(function (res) {
						return res.json();
					})
					.then(function (r) {
						busyRef.current = false;
						setBusy(false);
						if (r && r.ok === true) {
							setConfirmRef(null);
							onSwitched();
						} else {
							setError(r && r.error ? r.error : "switch failed");
						}
					})
					.catch(function (e) {
						busyRef.current = false;
						setBusy(false);
						setError(String((e && e.message) || e));
					});
			};

			var pick = function (name) {
				if (busyRef.current) return;
				if (running) {
					// agent 运行中：任何分支点击都先进确认条（确认条已弹出时点
					// 其他分支只更新目标，不直接切换——防旁路）
					setConfirmRef(name);
					return;
				}
				postSwitch({ mode: "switch", ref: name });
			};

			var create = function () {
				var name = newName.trim();
				if (name === "" || busyRef.current) return;
				var payload = { mode: "create", ref: name };
				var start = newStart.trim();
				if (start !== "") payload.startPoint = start;
				postSwitch(payload);
			};

			var q = query.trim().toLowerCase();
			var locals = (list && Array.isArray(list.local) ? list.local : []).filter(function (b) {
				return q === "" || b.name.toLowerCase().indexOf(q) !== -1;
			});
			var remotes = (list && Array.isArray(list.remote) ? list.remote : []).filter(function (b) {
				return q === "" || b.name.toLowerCase().indexOf(q) !== -1;
			});
			var showRemote = remoteOpen || q !== "";

			var row = function (b, kind) {
				var isCurrent = kind === "local" && b.current === true;
				var ab = (b.ahead || 0) + (b.behind || 0);
				return h(
					"div",
					{
						key: kind + ":" + b.name,
						onClick: function () {
							if (isCurrent) return;
							pick(b.name);
						},
						style: {
							display: "flex",
							alignItems: "center",
							gap: 6,
							height: 30,
							padding: "0 10px",
							borderRadius: 6,
							cursor: isCurrent || busy ? "default" : "pointer",
							background: isCurrent ? "var(--dsw-alias-interactive-bg-hover)" : undefined,
							opacity: busy ? 0.6 : 1
						}
					},
					h(
						"span",
						{
							style: {
								width: 12,
								flex: "none",
								color: "var(--dsw-alias-label-tertiary)",
								fontSize: 10,
								textAlign: "center"
							}
						},
						isCurrent ? "●" : ""
					),
					h(
						"span",
						{
							style: {
								flex: 1,
								minWidth: 0,
								fontSize: 12,
								lineHeight: "18px",
								color: "var(--dsw-alias-label-primary)",
								overflow: "hidden",
								textOverflow: "ellipsis",
								whiteSpace: "nowrap"
							}
						},
						b.name
					),
					kind === "local" && ab > 0
						? h(
							"span",
							{
								style: {
									flex: "none",
									fontSize: 11,
									color: "var(--dsw-alias-label-tertiary)"
								}
							},
							"↑" + (b.ahead || 0) + " ↓" + (b.behind || 0)
						)
						: null,
					b.time
						? h(
							"span",
							{
								style: {
									flex: "none",
									fontSize: 11,
									color: "var(--dsw-alias-label-caption)"
								}
							},
							b.time
						)
						: null
				);
			};

			var btnBase = {
				height: 26,
				padding: "0 10px",
				borderRadius: 6,
				border: "1px solid var(--dsw-alias-border-l2)",
				background: "transparent",
				color: "var(--dsw-alias-label-secondary)",
				fontSize: 12,
				lineHeight: "14px",
				cursor: "pointer",
				flex: "none"
			};

			var left = pos
				? Math.max(8, Math.min(pos.left, window.innerWidth - MENU_W - 8))
				: 8;
			var top = pos ? pos.bottom + 6 : 40;

			return h(
				"div",
				{
					ref: menuRef,
					"data-git-status-menu": "",
					style: {
						position: "fixed",
						left: left + "px",
						top: top + "px",
						width: MENU_W + "px",
						maxHeight: 400,
						display: "flex",
						flexDirection: "column",
						zIndex: 1000,
						boxSizing: "border-box",
						border: "1px solid var(--dsw-alias-border-inverted)",
						background: "var(--dsw-specific-menu)",
						borderRadius: 12,
						boxShadow: "var(--dsw-shadow-lv3)",
						padding: 8,
						color: "var(--dsw-alias-label-secondary)",
						fontSize: 12,
						fontFamily: "system-ui"
					}
				},
				h("input", {
					value: query,
					onChange: function (e) {
						setQuery(e.target.value);
					},
					autoFocus: true,
					placeholder: t("menu.search"),
					style: Object.assign({}, inputStyle, { width: "100%" })
				}),
				h(
					"div",
					{ style: { flex: 1, minHeight: 80, overflowY: "auto", margin: "6px 0" } },
					list === null && error === null
						? h("div", { style: sectionLabelStyle }, "…")
						: null,
					locals.length > 0
						? h("div", { style: sectionLabelStyle }, t("menu.local") + " (" + locals.length + ")")
						: null,
					locals.slice(0, 50).map(function (b) {
							return row(b, "local");
						}),
					remotes.length > 0
						? h(
							"div",
							{
								style: Object.assign({}, sectionLabelStyle, { cursor: "pointer" }),
								onClick: function () {
									setRemoteOpen(!remoteOpen);
								}
							},
							t("menu.remote") + " (" + remotes.length + ") " + (showRemote ? "▾" : "▸")
						)
						: null,
					showRemote
						? remotes.slice(0, 50).map(function (b) {
								return row(b, "remote");
							})
						: null,
					list !== null && locals.length === 0 && remotes.length === 0
						? h("div", { style: sectionLabelStyle }, t("menu.none"))
						: null
				),
				confirmRef !== null
					? h(
						"div",
						{
							style: {
								display: "flex",
								alignItems: "center",
								gap: 6,
								borderTop: "1px solid var(--dsw-alias-border-l1)",
								paddingTop: 8
							}
						},
						h(
							"span",
							{ style: { flex: 1, fontSize: 11, lineHeight: "16px" } },
							t("menu.confirm", { ref: confirmRef })
						),
						h(
							"button",
							{
								type: "button",
								onClick: function () {
									postSwitch({ mode: "switch", ref: confirmRef });
								},
								style: Object.assign({}, btnBase, { color: "#ef4444", borderColor: "#ef4444" })
							},
							t("menu.confirmYes")
						),
						h(
							"button",
							{
								type: "button",
								onClick: function () {
									setConfirmRef(null);
								},
								style: btnBase
							},
							t("menu.cancel")
						)
						)
						: h(
						"div",
						{
							style: {
								display: "flex",
								gap: 6,
								alignItems: "center",
								borderTop: "1px solid var(--dsw-alias-border-l1)",
								paddingTop: 8
							}
						},
						h("input", {
							value: newName,
							onChange: function (e) {
									setNewName(e.target.value);
								},
							onKeyDown: function (e) {
									if (e.key === "Enter") create();
								},
							placeholder: t("menu.newName"),
							style: Object.assign({}, inputStyle, { flex: 1, minWidth: 0 })
						}),
						h("input", {
							value: newStart,
							onChange: function (e) {
									setNewStart(e.target.value);
								},
							onKeyDown: function (e) {
									if (e.key === "Enter") create();
								},
							placeholder: t("menu.newStart"),
							style: Object.assign({}, inputStyle, { width: 92, flex: "none" })
						}),
						h(
							"button",
							{
								type: "button",
								disabled: busy || newName.trim() === "",
								onClick: create,
								style: Object.assign({}, btnBase, {
									color: "var(--dsw-alias-label-primary)"
								})
							},
							t("menu.create")
						)
						),
				error !== null
					? h(
						"div",
						{
							style: {
								marginTop: 6,
								padding: "6px 8px",
								borderRadius: 6,
								background: "rgba(239, 68, 68, 0.12)",
								color: "var(--dsw-alias-label-primary)",
								fontSize: 11,
								lineHeight: "16px",
								whiteSpace: "pre-wrap",
								wordBreak: "break-word"
							}
						},
						String(error)
					)
					: null,
				busy
					? h(
						"div",
						{ style: { marginTop: 4, fontSize: 11, color: "var(--dsw-alias-label-caption)" } },
						t("menu.busy")
					)
					: null
			);
		}

		/**
		 * B 头部徽标（conversation.session.header.actions）：当前分支 chip，
		 * 点击弹分支菜单；非 git 会话整体不渲染。会话 running 时切换需二次确认。
		 */
		function GitStatusBadge(props) {
			var t = tOf(props);
			var sessionId = props.sessionId || (props.session && props.session.sessionId);
			var poll = useGitStatus(sessionId);
			var snap = poll[0];
			var refresh = poll[1];
			var running =
				typeof props.useSession === "function" ? props.useSession(function (s) { return s.running; }) : false;
			var openState = react.useState(false);
			var open = openState[0];
			var setOpen = openState[1];
			var rectState = react.useState(null);
			var rect = rectState[0];
			var setRect = rectState[1];
			var btnRef = react.useRef(null);

			if (snap === null || snap.git !== true) return null;

			var label =
				snap.detached === true
					? "@" + (snap.head && snap.head.short ? snap.head.short : "detached")
					: snap.branch || "?";
			var isWorktree = snap.worktree && snap.worktree.linked;
			var dirtyCount = (snap.staged || 0) + (snap.unstaged || 0) + (snap.untracked || 0);

			var toggle = function () {
				if (!open && btnRef.current) setRect(btnRef.current.getBoundingClientRect());
				setOpen(!open);
			};
			var onSwitched = function () {
				setOpen(false);
				refresh();
			};

			return h(
				react.Fragment,
				null,
				h(
					"button",
					{
						ref: btnRef,
						type: "button",
						"data-git-status-badge": "",
						onClick: toggle,
						title: snap.cwd || "",
						style: {
							display: "inline-flex",
							alignItems: "center",
							gap: 4,
							height: 28,
							padding: "0 8px",
							borderRadius: 8,
							border: "1px solid var(--dsw-alias-border-l2)",
							background: open ? "var(--dsw-alias-interactive-bg-hover)" : "transparent",
							color: "var(--dsw-alias-label-secondary)",
							fontSize: 12,
							lineHeight: "16px",
							cursor: "pointer",
							maxWidth: 220,
							overflow: "hidden"
						}
					},
					h(
						"span",
						{
							style: {
								color: "var(--dsw-static-blue-450)",
								fontWeight: 500,
								flex: "none"
							}
						},
						isWorktree ? "⧉" : "⎇"
					),
					h(
						"span",
						{
							style: {
								color: "var(--dsw-alias-label-primary)",
								fontWeight: 500,
								minWidth: 0,
								overflow: "hidden",
								textOverflow: "ellipsis",
								whiteSpace: "nowrap"
							}
						},
						label
					),
					dirtyCount > 0
						? h("span", {
								title: String(dirtyCount),
								style: {
									width: 6,
									height: 6,
									borderRadius: 999,
									background: "var(--dsw-static-amber-500)",
									flex: "none"
								}
							})
						: null,
					h(
						"span",
						{ style: { color: "var(--dsw-alias-label-tertiary)", flex: "none" } },
						"▾"
					)
				),
				open
					? h(BranchMenu, {
							sessionId: sessionId,
							t: props.t,
							running: running,
							btnRect: rect,
							btnRef: btnRef,
							close: function () {
								setOpen(false);
							},
							onSwitched: onSwitched
						})
					: null
			);
		}

		var inject = ["slots", "locale"];

		function apply(ctx) {
			if (ctx.locale) {
				ctx.effect(function () {
					return ctx.locale.register(NS, { zh: zh, en: en });
				}, "git-status: dictionaries");
			}
			if (!ctx.slots) return;
			ctx.slots.inject("conversation.session.header.actions", function () {
				return ctx.slots.register({
						name: "conversation.session.header.actions",
						id: "git-status-badge",
						order: 5,
						locale: NS
					}, GitStatusBadge);
			});
			ctx.slots.inject("conversation.composer.dock", function () {
				return ctx.slots.register({
						name: "conversation.composer.dock",
						id: "git-status-line",
						order: 10,
						locale: NS
					}, GitStatusLine);
			});
		}

		exports.GitStatusBadge = GitStatusBadge;
		exports.GitStatusLine = GitStatusLine;
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
