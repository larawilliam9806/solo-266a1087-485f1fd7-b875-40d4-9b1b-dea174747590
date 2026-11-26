/* Orders index operations console — no frameworks, no external assets. */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var state = null;
  var actionPending = {};

  // -------------------------------------------------------------------------
  // API helpers
  // -------------------------------------------------------------------------

  function api(path, body) {
    var opts = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? "{}" : JSON.stringify(body)
    };
    return fetch(path, opts).then(function (resp) {
      return resp.json().catch(function () { return { ok: false, error: { message: "非 JSON 响应" } }; })
        .then(function (data) {
          if (!resp.ok || data.ok === false) {
            var err = (data && data.error) || {};
            var e = new Error(err.message || ("HTTP " + resp.status));
            e.code = err.code;
            e.data = data;
            throw e;
          }
          return data;
        });
    });
  }

  function toast(message, kind) {
    var el = document.createElement("div");
    el.className = "toast t-" + (kind || "info");
    el.textContent = message;
    $("toast-stack").appendChild(el);
    setTimeout(function () {
      el.style.transition = "opacity .4s";
      el.style.opacity = "0";
      setTimeout(function () { el.remove(); }, 420);
    }, 5200);
  }

  function withButton(id, key, fn) {
    var btn = $(id);
    btn.addEventListener("click", function () {
      if (actionPending[key]) return;
      actionPending[key] = true;
      var original = btn.innerHTML;
      btn.dataset.busy = "1";
      btn.innerHTML = '<span class="spinner"></span>' + btn.textContent.trim();
      fn()
        .then(function (data) {
          if (data && data.message) {
            var kind = data.reused || data.already_ready || data.already_absent ? "info" : "success";
            toast(data.message, kind);
          }
        })
        .catch(function (err) {
          toast(err.message || String(err), "error");
        })
        .finally(function () {
          actionPending[key] = false;
          delete btn.dataset.busy;
          btn.innerHTML = original;
          refresh();
        });
    });
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  withButton("btn-hold-begin", "holdBegin", function () {
    return api("/api/hold/begin", {});
  });
  withButton("btn-hold-commit", "holdCommit", function () {
    return api("/api/hold/commit", {}).then(function (d) {
      toast("暂留订单已提交，其它等待中的建索引流程将继续推进", "success");
      return d;
    });
  });
  withButton("btn-hold-rollback", "holdRollback", function () {
    return api("/api/hold/rollback", {}).then(function (d) {
      toast("暂留事务已回滚，未提交订单已撤销", "info");
      return d;
    });
  });

  withButton("btn-quick-order", "quickOrder", function () {
    return api("/api/orders", {}).then(function (d) {
      var box = document.createElement("div");
      box.className = "ok-box";
      box.setAttribute("data-testid", "quick-order-success");
      box.innerHTML = "✅ 新事务已提交：<strong>" + esc(d.order.order_no) +
        "</strong>（id=" + d.order.id + "，" + fmtMoney(d.order.amount) +
        "），耗时 <strong>" + d.elapsed_ms + " ms</strong>";
      var qr = $("quick-result");
      qr.innerHTML = "";
      qr.appendChild(box);
      toast("新订单已在独立事务中提交（" + d.elapsed_ms + " ms）", "success");
      return d;
    }).catch(function (err) {
      $("quick-result").innerHTML =
        '<div class="err-box" data-testid="quick-order-error">❌ ' + esc(err.message) + "</div>";
      throw err;
    });
  });

  withButton("btn-index-create", "create", function () {
    return api("/api/index/create", {});
  });
  withButton("btn-index-retry", "retry", function () {
    return api("/api/index/retry", {});
  });
  withButton("btn-index-cancel", "cancel", function () {
    return api("/api/index/cancel", {});
  });
  withButton("btn-index-cleanup", "cleanup", function () {
    return api("/api/index/cleanup", {});
  });

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  function esc(v) {
    if (v === null || v === undefined) return "";
    return String(v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function fmtMoney(v) {
    if (v === null || v === undefined) return "-";
    return "¥" + Number(v).toFixed(2);
  }
  function fmtAge(s) {
    if (s === null || s === undefined) return "-";
    if (s < 60) return s + " 秒";
    var m = Math.floor(s / 60), sec = Math.round(s % 60);
    if (m < 60) return m + " 分 " + sec + " 秒";
    return Math.floor(m / 60) + " 时 " + (m % 60) + " 分";
  }

  function render(s) {
    state = s;
    document.documentElement.dataset.phase = s.index.phase;
    renderChips(s);
    renderPhase(s);
    renderMeta(s);
    renderHold(s);
    renderBuild(s);
    renderBlockers(s);
    renderCommands(s);
    renderOrders(s);
    renderButtons(s);
    renderArchiveSummary(s.archive);
    $("raw-json").textContent = JSON.stringify(s, null, 2);
  }

  function renderChips(s) {
    var db = $("db-chip");
    db.className = "chip chip-ok";
    db.textContent = "数据库：已连接";
    var w = $("worker-chip");
    if (s.worker && s.worker.alive) {
      w.className = "chip chip-ok";
      w.textContent = "执行器 worker：在线" +
        (s.worker.info && s.worker.info.host ? "（" + s.worker.info.host + "）" : "");
    } else {
      w.className = "chip chip-bad";
      w.textContent = "执行器 worker：无心跳（操作可能不会被执行）";
    }
  }

  function renderPhase(s) {
    var idx = s.index;
    var badge = $("phase-badge");
    badge.dataset.phase = idx.phase;
    badge.className = "badge badge-" + idx.phase;
    var live = (idx.phase === "building" || idx.phase === "waiting_old_tx" || idx.phase === "cleaning");
    badge.innerHTML = (live ? '<span class="pulse"></span>' : "") + esc(idx.phase_label);
  }

  function renderMeta(s) {
    var idx = s.index;
    function flag(v) {
      return v ? '<span class="flag-ok">true ✓</span>' : '<span class="flag-bad">false</span>';
    }
    $("index-meta").innerHTML =
      "<dt>索引名</dt><dd><code>" + esc(idx.name) + "</code>（表 <code>" + esc(idx.table) + "</code>）</dd>" +
      "<dt>目录存在</dt><dd>" + (idx.exists ? "是" : "否") + "</dd>" +
      "<dt>indisvalid</dt><dd>" + flag(idx.valid) + " <span class='hint' style='display:inline'>（能否被查询使用）</span></dd>" +
      "<dt>indisready</dt><dd>" + flag(idx.ready) + "</dd>" +
      "<dt>大小</dt><dd>" + esc(idx.size_pretty || "-") + "</dd>" +
      "<dt>定义</dt><dd>" + (idx.definition ? "<code>" + esc(idx.definition) + "</code>" : "—") + "</dd>";
  }

  function renderHold(s) {
    var h = s.hold;
    var panel = $("hold-panel");
    var begin = $("btn-hold-begin"), commit = $("btn-hold-commit"), rollback = $("btn-hold-rollback");
    if (h && h.active) {
      panel.classList.remove("hidden");
      panel.classList.add("hold-open");
      var oid = h.order_id, no = h.order_no;
      panel.innerHTML =
        '<div class="kv">' +
        "<dt>事务状态</dt><dd><span class='state-pill state-idleintx'>● " + esc(h.state || "idle in transaction") + "</span>（连接仍开着，订单未提交）</dd>" +
        "<dt>后端 PID</dt><dd><code>" + esc(h.backend_pid) + "</code></dd>" +
        "<dt>已持续</dt><dd><strong>" + fmtAge(h.xact_age_s) + "</strong></dd>" +
        "<dt>暂留订单</dt><dd>" + esc(no || "") + "（id=" + esc(oid) + "，" + fmtMoney(h.amount) + "，客户：" + esc(h.customer_name) + "）</dd>" +
        "</div>";
      begin.disabled = true;
      commit.disabled = false;
      rollback.disabled = false;
      begin.textContent = "已有暂留事务进行中";
    } else {
      panel.classList.add("hidden");
      panel.classList.remove("hold-open");
      panel.innerHTML = "";
      begin.disabled = !!actionPending.holdBegin;
      commit.disabled = true;
      rollback.disabled = true;
      begin.textContent = "开启事务并写入订单（暂不提交）";
      if (h && h.status === "lost") {
        panel.classList.remove("hidden");
        panel.innerHTML = "⚠️ 之前的暂留事务已不存在（服务/执行器重启会导致数据库回滚未提交事务），库中已无该未提交订单。";
      }
    }
  }

  function renderBuild(s) {
    var b = s.build, panel = $("build-panel");
    if (b) {
      panel.classList.remove("hidden");
      panel.classList.add("build-live");
      panel.innerHTML =
        '<div class="kv">' +
        "<dt>构建会话</dt><dd>PID <code>" + esc(b.pid) + "</code> · " + esc(b.application_name || "") +
          (b.command_id ? " · 命令 #" + b.command_id : "") + "</dd>" +
        "<dt>语句时长</dt><dd>" + fmtAge(b.query_age_s) + "</dd>" +
        "<dt>等待事件</dt><dd>" + (b.wait_event_type ? esc(b.wait_event_type) + " / <strong>" + esc(b.wait_event) + "</strong>" : "无（可能正在扫描/排序索引数据）") + "</dd>" +
        "<dt>当前语句</dt><dd><code>" + esc(b.query || "").slice(0, 300) + "</code></dd>" +
        "</div>";
    } else if (s.cleanup_session) {
      var d = s.cleanup_session;
      panel.classList.remove("hidden");
      panel.classList.remove("build-live");
      panel.innerHTML =
        '<div class="kv"><dt>清理会话</dt><dd>PID <code>' + esc(d.pid) + "</code> · 已执行 " +
        fmtAge(d.query_age_s) + "</dd><dt>等待事件</dt><dd>" +
        (d.wait_event ? esc(d.wait_event_type) + " / <strong>" + esc(d.wait_event) + "</strong>（旧事务结束后会自动完成）" : "无") +
        "</dd></div>";
    } else {
      panel.classList.add("hidden");
      panel.innerHTML = "";
    }
  }

  function renderBlockers(s) {
    var tbody = $("blockers-table").querySelector("tbody");
    var rows = s.blockers || [];
    var building = s.index.phase === "building" || s.index.phase === "waiting_old_tx" || s.index.phase === "cleaning";
    $("blockers-hint").textContent = building
      ? "下列持有旧快照/事务的会话结束后，CONCURRENTLY 的等待阶段才会越过；期间新的短事务仍可提交。"
      : "当前没有进行中的索引 DDL；下表展示库中现存的事务会话。";

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#94a3b8">没有打开的事务会话</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map(function (r) {
      var judgement;
      if (r.blocks_build && (s.index.phase === "waiting_old_tx" || s.index.phase === "cleaning")) {
        judgement = '<span class="tag tag-block">阻挡 DDL</span>';
      } else {
        judgement = '<span class="tag tag-other">旧事务</span>';
      }
      if (r.is_hold) judgement += '<span class="tag tag-hold">本页暂留</span>';
      return "<tr class='" + (r.is_hold ? "is-hold" : "") + "'>" +
        "<td><code>" + esc(r.pid) + "</code></td>" +
        "<td>" + esc(r.application_name || r.usename || "") + "</td>" +
        "<td><span class='state-pill state-" + esc((r.state || "").replace(/\s/g, "")) + "'>" + esc(r.state || "") + "</span></td>" +
        "<td class='num'>" + fmtAge(r.xact_age_s) + "</td>" +
        "<td>" + (r.wait_event ? esc(r.wait_event_type) + "/" + esc(r.wait_event) : "-") + "</td>" +
        "<td>" + judgement + "</td>" +
        "<td title='" + esc(r.query || "") + "'>" + esc((r.query || "").slice(0, 80)) + "</td>" +
        "</tr>";
    }).join("");
  }

  var CMD_LABELS = {
    hold_begin: "开启暂留事务", hold_commit: "提交暂留订单", hold_rollback: "回滚暂留订单",
    index_create: "发起建索引", index_cleanup: "清理无效索引"
  };

  function renderCommands(s) {
    var ul = $("command-log");
    var cmds = s.commands || [];
    if (!cmds.length) {
      ul.innerHTML = '<li class="st-queued">暂无操作记录</li>';
      return;
    }
    ul.innerHTML = cmds.map(function (c) {
      var result = "";
      if (c.result) {
        try {
          var r = c.result;
          var bits = [];
          if (r.reused) bits.push("沿用已有任务");
          if (r.already_ready) bits.push("索引已可用");
          if (r.already_absent) bits.push("索引本就不存在");
          if (r.created) bits.push("创建成功");
          if (r.cleaned) bits.push("残留已删除");
          if (r.held) bits.push("已暂留订单 " + (r.order && r.order.order_no));
          if (r.committed) bits.push("已提交");
          if (r.rolled_back) bits.push("已回滚");
          if (r.pid) bits.push("PID " + r.pid);
          if (bits.length) result = '<div class="cmd-result">' + esc(bits.join(" · ")) + "</div>";
        } catch (e) { /* ignore */ }
      }
      return '<li class="st-' + esc(c.status) + '">' +
        '<div class="cmd-head">' +
        '<span class="cmd-name">#' + c.id + " " + esc(CMD_LABELS[c.cmd] || c.cmd) + "</span>" +
        '<span class="cmd-status">' + esc(c.status) + "</span>" +
        (c.backend_pid ? "<span>PID " + esc(c.backend_pid) + "</span>" : "") +
        '<span class="cmd-time">' + esc(c.created_text || "") + "</span>" +
        "</div>" +
        result +
        (c.error ? '<div class="cmd-error">' + esc(c.error) + "</div>" : "") +
        "</li>";
    }).join("");
  }

  function renderOrders(s) {
    $("order-count").textContent = Number(s.order_count || 0).toLocaleString();
    var tb = $("recent-orders").querySelector("tbody");
    var orders = s.recent_orders || [];
    if (!orders.length) {
      tb.innerHTML = '<tr><td colspan="6" style="text-align:center;color:#94a3b8">暂无订单</td></tr>';
      return;
    }
    tb.innerHTML = orders.map(function (o) {
      return "<tr><td>" + esc(o.id) + "</td><td><code>" + esc(o.order_no) + "</code></td>" +
        "<td>" + esc(o.customer_name) + "</td><td class='num'>" + fmtMoney(o.amount) + "</td>" +
        "<td>" + esc(o.status) + "</td><td>" + esc((o.created_at || "").replace("T", " ").slice(0, 19)) + "</td></tr>";
    }).join("");
  }

  function renderButtons(s) {
    var phase = s.index.phase;
    var create = $("btn-index-create");
    var retry = $("btn-index-retry");
    var cancel = $("btn-index-cancel");
    var cleanup = $("btn-index-cleanup");
    var guide = $("action-guidance");

    // Defaults by phase; busy clicks keep their spinner via dataset.busy.
    function setBtn(btn, disabled, text) {
      if (btn.dataset.busy) return; // click handler restores later
      btn.disabled = disabled;
      if (text) btn.textContent = text;
    }

    if (phase === "absent") {
      setBtn(create, false, "发起建索引");
      setBtn(retry, false, "重试建索引（=重新发起）");
      setBtn(cancel, true, "取消构建");
      setBtn(cleanup, true, "清理无效索引");
      guide.className = "guidance g-info";
      guide.textContent = "当前没有同名索引，可以发起 CREATE INDEX CONCURRENTLY；若库中存在旧事务，构建会停在等待阶段，但不影响新订单提交。";
    } else if (phase === "building" || phase === "waiting_old_tx") {
      setBtn(create, false, "再次发起（沿用在途构建）");
      setBtn(retry, true, "重试建索引");
      setBtn(cancel, false, "取消构建");
      setBtn(cleanup, true, "清理无效索引（构建中，禁止清理）");
      guide.className = "guidance " + (phase === "waiting_old_tx" ? "g-warn" : "g-info");
      guide.textContent = phase === "waiting_old_tx"
        ? "构建正在等待上表中的旧事务结束。此时点“发起建索引”不会新建第二个任务；新订单请用左侧按钮验证可正常提交。也可以提交/回滚本页暂留订单让构建继续。"
        : "索引正在构建中，重复发起会沿用同一在途任务；活动构建会话不能被当作残留清理。";
    } else if (phase === "cleaning") {
      setBtn(create, true, "发起建索引");
      setBtn(retry, true, "重试建索引（等待清理完成）");
      setBtn(cancel, true, "取消构建");
      setBtn(cleanup, true, "清理进行中…");
      guide.className = "guidance g-warn";
      guide.textContent = "DROP INDEX CONCURRENTLY 正在清理残留；若在等待旧事务，结束对应事务后会自动完成，完成前不能重试。";
    } else if (phase === "invalid") {
      setBtn(create, true, "发起建索引（需先清理）");
      setBtn(retry, true, "重试建索引（需先清理）");
      setBtn(cancel, true, "取消构建");
      setBtn(cleanup, false, "清理无效索引");
      guide.className = "guidance g-danger";
      guide.textContent = "pg_index 显示该索引 indisvalid=false 且没有活动构建会话：这是取消/失败留下的无效索引。请先清理；清理完成（索引消失）后重试按钮才会解锁。";
    } else if (phase === "ready") {
      setBtn(create, true, "索引已存在且可用");
      setBtn(retry, true, "重试建索引");
      setBtn(cancel, true, "取消构建");
      setBtn(cleanup, true, "清理无效索引");
      guide.className = "guidance g-ok";
      guide.textContent = "索引有效（indisvalid=true, indisready=true），重启 web 后仍会按数据库实况显示成功；有效索引会被保留，不会清理。";
    }
  }

  // -------------------------------------------------------------------------
  // Historical order archive
  // -------------------------------------------------------------------------

  var archivePreviewData = null;
  var archiveBusy = false;

  function genBatchNo() {
    var d = new Date();
    function p2(n) { return String(n).padStart(2, "0"); }
    var stamp = "" + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) +
      "-" + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
    var rand = Math.random().toString(36).slice(2, 6).toUpperCase();
    return "ARC-" + stamp + "-" + rand;
  }

  function archiveRangeBody(extra) {
    var body = {
      batch_no: $("archive-batch-no").value.trim(),
      start_at: $("archive-start").value || null,
      end_at: $("archive-end").value || null
    };
    if (extra) Object.keys(extra).forEach(function (k) { body[k] = extra[k]; });
    return body;
  }

  function setArchiveBusy(busy) {
    archiveBusy = busy;
    ["btn-archive-preview", "btn-archive-confirm", "btn-archive-replay",
      "btn-archive-gen-batch"].forEach(function (id) {
      var b = $(id);
      if (b) b.disabled = busy;
    });
  }

  function archiveMessage(kind, html) {
    var box = $("archive-message");
    if (!html) { box.innerHTML = ""; return; }
    box.innerHTML = '<div class="msg-' + kind + '" data-testid="archive-message-' +
      kind + '">' + html + "</div>";
  }

  function hideConflicts() {
    $("archive-conflicts").classList.add("hidden");
    $("archive-conflict-table").querySelector("tbody").innerHTML = "";
  }

  function renderArchivePreview(data) {
    archivePreviewData = data;
    var tb = $("archive-preview-table").querySelector("tbody");
    var orders = data.orders || data.items || [];
    var batchNo = ($("archive-batch-no").value || "").trim() || data.batch_no || "";
    $("archive-preview-summary").textContent =
      "共 " + orders.length + " 笔" +
      (data.total_count !== undefined && data.total_count !== null
        ? "（范围内已完成订单总计 " + data.total_count + " 笔" +
          (data.has_more ? "，仅预览最早的 " + orders.length + " 笔" : "") + "）"
        : "");
    if (!orders.length) {
      tb.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#94a3b8">' +
        "该时间范围内没有已完成（done）订单</td></tr>";
      return;
    }
    tb.innerHTML = orders.map(function (o) {
      return '<tr data-testid="archive-preview-row" data-order-no="' + esc(o.order_no) + '">' +
        '<td class="archive-order-no" data-testid="archive-preview-order-no"><code>' + esc(o.order_no) + "</code></td>" +
        '<td data-testid="archive-preview-batch-no"><span class="batch-pill">' + esc(batchNo) + "</span></td>" +
        "<td>" + esc(o.id) + "</td>" +
        "<td>" + esc(o.customer_name) + "</td>" +
        '<td class="num">' + fmtMoney(o.amount) + "</td>" +
        "<td>" + esc(o.status) + "</td>" +
        "<td>" + esc((o.created_at || "").replace("T", " ").slice(0, 19)) + "</td>" +
        "</tr>";
    }).join("");
  }

  function renderConflicts(data) {
    var panel = $("archive-conflicts");
    var tb = $("archive-conflict-table").querySelector("tbody");
    var conflicts = data.conflicts || data.conflict_orders ||
      (data.error && data.error.conflicts) || [];
    panel.classList.remove("hidden");
    tb.innerHTML = conflicts.map(function (c) {
      var batch = c.batch_no || c.archived_by_batch || c.archived_by_batch_no || "";
      return '<tr class="conflict-row" data-testid="archive-conflict-row" data-order-no="' +
        esc(c.order_no || "") + '">' +
        '<td class="archive-order-no" data-testid="archive-conflict-order-no"><code>' +
          esc(c.order_no || ("#" + c.id)) + "</code></td>" +
        "<td>" + esc(c.id == null ? "" : c.id) + "</td>" +
        '<td data-testid="archive-conflict-batch">' +
          (batch ? '<span class="conflict-batch-pill">' + esc(batch) + "</span>" : "—") + "</td>" +
        "<td>" + esc((c.archived_at || "").replace("T", " ").slice(0, 19)) + "</td>" +
        "<td>" + esc(c.message || c.reason || "已不在主表") + "</td>" +
        "</tr>";
    }).join("");
    try { panel.scrollIntoView({ behavior: "smooth", block: "nearest" }); } catch (e) { /* noop */ }
  }

  function renderArchiveResult(data) {
    var panel = $("archive-result");
    var tb = $("archive-result-table").querySelector("tbody");
    var orders = data.orders || data.archived_orders || data.items || [];
    if ((!orders || !orders.length) && (data.order_nos || []).length) {
      orders = data.order_nos.map(function (no) {
        return { order_no: no, batch_no: data.batch_no };
      });
    }
    var idem = !!(data.idempotent || data.already_archived || data.reused);
    panel.classList.remove("hidden");
    panel.classList.toggle("idempotent", idem);
    $("archive-result-title").textContent = idem
      ? "✅ 该批号已归档过 · 返回原始订单清单（未重复归档）"
      : "✅ 归档成功 · 已整批移入归档表并从主表移除";
    $("archive-result-meta").innerHTML =
      '<span class="pill" data-testid="archive-result-batch">批号 ' + esc(data.batch_no || "") + "</span>" +
      '<span class="pill" data-testid="archive-result-count">' + (data.count != null ? data.count : orders.length) + " 笔</span>" +
      (idem ? '<span class="pill">幂等返回 / 刷新后可凭批号再次查看</span>' : "");
    tb.innerHTML = orders.map(function (o) {
      var bno = o.batch_no || data.batch_no || "";
      return '<tr class="row-archived" data-testid="archive-result-row" data-order-no="' +
        esc(o.order_no) + '">' +
        '<td class="archive-order-no" data-testid="archive-result-order-no"><code>' + esc(o.order_no) + "</code></td>" +
        '<td data-testid="archive-result-batch-no"><span class="batch-pill">' + esc(bno) + "</span></td>" +
        "<td>" + esc(o.id == null ? "" : o.id) + "</td>" +
        "<td>" + esc((o.created_at || "").replace("T", " ").slice(0, 19)) + "</td>" +
        "</tr>";
    }).join("");
    try { panel.scrollIntoView({ behavior: "smooth", block: "nearest" }); } catch (e) { /* noop */ }
  }

  function renderArchiveSummary(archive) {
    if (!archive) return;
    var totalEl = $("archive-total-count");
    if (totalEl) totalEl.textContent = Number(archive.archive_count || 0).toLocaleString();
    var tb = $("archive-batches-table").querySelector("tbody");
    var batches = archive.recent_batches || [];
    if (!batches.length) {
      tb.innerHTML = '<tr><td colspan="4" style="text-align:center;color:#94a3b8">暂无成功归档批次</td></tr>';
      return;
    }
    tb.innerHTML = batches.map(function (b) {
      var nos = b.order_nos || [];
      var preview = nos.slice(0, 12).map(function (n) {
        return "<code>" + esc(n) + "</code>";
      }).join(" ");
      if (nos.length > 12) preview += ' <span class="hint">…等 ' + nos.length + " 笔</span>";
      return '<tr data-testid="archive-batch-row" data-batch-no="' + esc(b.batch_no) + '">' +
        '<td data-testid="archive-batch-no-cell"><span class="batch-pill">' + esc(b.batch_no) + "</span></td>" +
        '<td class="num">' + esc(b.order_count) + "</td>" +
        "<td>" + esc(b.confirmed_text || (b.confirmed_at || "").replace("T", " ").slice(0, 19)) + "</td>" +
        "<td>" + preview + "</td>" +
        "</tr>";
    }).join("");
  }

  function initArchive() {
    if (!$("archive-card")) return;
    $("archive-batch-no").value = genBatchNo();
    // Wide deterministic defaults covering all seeded orders.
    $("archive-start").value = "2000-01-01T00:00:00";
    $("archive-end").value = "2099-12-31T23:59:59";

    $("btn-archive-gen-batch").addEventListener("click", function () {
      $("archive-batch-no").value = genBatchNo();
    });
    $("archive-batch-no").addEventListener("input", function () {
      // Keep the 批号 column in sync with the chosen batch number.
      if (archivePreviewData) renderArchivePreview(archivePreviewData);
    });

    $("btn-archive-preview").addEventListener("click", function () {
      if (archiveBusy) return;
      var batchNo = $("archive-batch-no").value.trim();
      if (!batchNo) {
        archiveMessage("err", "请先填写批号再预览（批号会显示在清单中）");
        return;
      }
      setArchiveBusy(true);
      archiveMessage("info", "正在查询最早的已完成订单…");
      api("/api/archive/preview", archiveRangeBody())
        .then(function (data) {
          renderArchivePreview(data);
          hideConflicts();
          var n = (data.orders || []).length;
          archiveMessage("ok", "预览完成：" + n + " 笔最早创建的已完成订单（预览未锁定订单，不同批号仍可预览到同一笔）。核对后点「确认归档」。");
        })
        .catch(function (err) {
          archivePreviewData = null;
          archiveMessage("err", "预览失败：" + esc(err.message || String(err)));
        })
        .finally(function () { setArchiveBusy(false); });
    });

    $("btn-archive-confirm").addEventListener("click", function () {
      if (archiveBusy) return;
      var batchNo = $("archive-batch-no").value.trim();
      if (!batchNo) {
        archiveMessage("err", "请先填写批号");
        return;
      }
      var body = archiveRangeBody();
      // Send the exact on-screen manifest when we have one; otherwise the
      // server replays an existing batch or derives the range manifest.
      if (archivePreviewData && (archivePreviewData.orders || []).length) {
        body.orders = archivePreviewData.orders.map(function (o) {
          return { id: o.id, order_no: o.order_no };
        });
      }
      setArchiveBusy(true);
      archiveMessage("info", "正在一个事务内搬移清单并核对冲突…");
      api("/api/archive/confirm", body)
        .then(function (data) {
          hideConflicts();
          renderArchiveResult(data);
          archivePreviewData = null;
          var n = data.count != null ? data.count : (data.orders || []).length;
          var okMsg = "归档成功：" + (data.message || ("共 " + n + " 笔订单已移入归档表并从主表移除"));
          archiveMessage("ok", "✅ " + esc(okMsg));
          toast(okMsg, "success");
          refresh();
        })
        .catch(function (err) {
          var d = err.data || {};
          if (err.code === "ARCHIVE_CONFLICT" || d.code === "ARCHIVE_CONFLICT" ||
              (d.error && d.error.code === "ARCHIVE_CONFLICT")) {
            renderConflicts(d);
            archiveMessage("err", esc((d.error && d.error.message) || err.message ||
              "存在冲突订单，整批未动"));
            toast("归档冲突：有订单已被其它批次移走，整批未动", "error");
          } else {
            archiveMessage("err", "归档失败（两张表的改动应已回滚）：" +
              esc(err.message || String(err)));
            toast(err.message || "归档失败", "error");
          }
          refresh();
        })
        .finally(function () { setArchiveBusy(false); });
    });

    // Pure lookup of an already-confirmed batch (used after refresh).
    $("btn-archive-replay").addEventListener("click", function () {
      if (archiveBusy) return;
      var batchNo = $("archive-batch-no").value.trim();
      if (!batchNo) {
        archiveMessage("err", "请先填写要查询的批号");
        return;
      }
      setArchiveBusy(true);
      archiveMessage("info", "正在按批号查询原始归档清单…");
      fetch("/api/archive/status?batch_no=" + encodeURIComponent(batchNo))
        .then(function (r) { return r.json().then(function (j) { return { status: r.status, body: j }; }); })
        .then(function (res) {
          if (res.status === 404 || res.body.found === false) {
            archiveMessage("info", "批号 " + esc(batchNo) +
              " 尚无成功归档记录。可先「预览」再「确认归档」；若该批号刚确认过，请稍后重试。");
            $("archive-result").classList.add("hidden");
            return;
          }
          if (!res.body.ok) throw new Error((res.body.error || {}).message || "查询失败");
          hideConflicts();
          renderArchiveResult(res.body);
          archiveMessage("ok", "已找到批号 " + esc(batchNo) + " 的成功归档记录，以下为原始订单号（只读重放，未再次写库）。");
        })
        .catch(function (err) {
          archiveMessage("err", "查询批号失败：" + esc(err.message || String(err)));
        })
        .finally(function () { setArchiveBusy(false); });
    });
  }

  // -------------------------------------------------------------------------
  // Polling
  // -------------------------------------------------------------------------

  function refresh() {
    return fetch("/api/status").then(function (r) { return r.json(); }).then(function (s) {
      if (s && s.ok !== false) render(s);
    }).catch(function () {
      $("db-chip").className = "chip chip-bad";
      $("db-chip").textContent = "无法获取状态（web/数据库？）";
    });
  }

  initArchive();
  refresh();
  setInterval(refresh, 1500);
})();
