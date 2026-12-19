import path from "path";
import maybeClosePublishWindow from "./closeWindow.js";
import { resolveVideoLinkOption } from "../../../shared/videoLink.js";
import {
  isCreativeStatementNone,
  resolveSphCreativeStatementLabel,
} from "../../../shared/creativeStatement.js";
import { attachSphVideoLink } from "./sphLink.js";
import { applySphLocation } from "./sphLocation.js";
import {
  WAIT_SELECTOR_APPEAR_MS,
  WAIT_UPLOAD_PROCESSING_MS,
  pollPageUntil,
  throwIfPublishCanceled,
} from "./uploadTimeouts.js";
import { capturePublishFailureDiagnostics } from "./publishDiagnostics.js";
import { revealPublishVerificationWindow } from "../publishWindowPresentation.js";
import { clickSphPublish } from "./sphPublishSubmit.js";
import {
  inspectSphPublishConfirmation,
  resolveSphPublishConfirmationTimeoutMs,
  waitForSphPublishConfirmation,
} from "./sphPublishConfirmation.js";
import { observeSphSubmitRequests } from "./sphSubmitDiagnostics.js";

const SEL_ORIGINAL_CHECKBOX =
  "wujie-app.wujie_iframe >>> .declare-original-checkbox .ant-checkbox-wrapper";
const SEL_ORIGINAL_DIALOG_CHECK =
  "wujie-app.wujie_iframe >>> .declare-original-dialog .weui-desktop-dialog label.ant-checkbox-wrapper";
const SEL_ORIGINAL_DIALOG_OK =
  "wujie-app.wujie_iframe >>> .declare-original-dialog .weui-desktop-dialog button.weui-desktop-btn_primary";

/**
 * 声明原创：部分账号/版本无入口或已默认处理，失败不影响后续发布。
 */
async function tryDeclareOriginal(page) {
  let yInput;
  try {
    yInput = await page.waitForSelector(SEL_ORIGINAL_CHECKBOX, {
      timeout: 3000,
    });
  } catch (_) {
    console.log("声明原创：未找到勾选入口，跳过");
    return;
  }

  try {
    await yInput.click();
  } catch (e) {
    console.warn(
      "声明原创：勾选入口点击失败，跳过",
      e && e.message ? e.message : e
    );
    return;
  }

  try {
    await page.waitForSelector(
      "wujie-app.wujie_iframe >>> .weui-desktop-dialog__bd .protocol-text",
      { timeout: 2500 }
    );
    const protocol = await page.$(
      "wujie-app.wujie_iframe >>> .weui-desktop-dialog__bd .protocol-text"
    );
    if (protocol) await protocol.click();
    await page.waitForTimeout(300);
    const clicked = await page.evaluate(() => {
      const app = document.querySelector("wujie-app.wujie_iframe");
      if (!app || !app.shadowRoot) return false;
      const bodies = app.shadowRoot.querySelectorAll(
        ".weui-desktop-dialog__bd"
      );
      for (const body of bodies) {
        const dlg = body.closest(".weui-desktop-dialog") || body.parentElement;
        const btns = (dlg || body).querySelectorAll(
          "button.weui-desktop-btn_primary"
        );
        for (const btn of btns) {
          if (
            String(btn.textContent || "")
              .trim()
              .includes("声明原创")
          ) {
            btn.click();
            return true;
          }
        }
      }
      return false;
    });
    if (clicked) await page.waitForTimeout(800);
  } catch (_) {
    /* 非首次账号或协议弹窗未出现 */
  }

  try {
    const cBox = await page.waitForSelector(SEL_ORIGINAL_DIALOG_CHECK, {
      timeout: 3000,
    });
    await cBox.click();
    const aBtn = await page.waitForSelector(SEL_ORIGINAL_DIALOG_OK, {
      timeout: 3000,
    });
    await aBtn.click();
  } catch (_) {
    console.log("声明原创：未出现后续确认框或已完成，跳过");
  }
}

/**
 * 选择视频号「视频标注」（.post-with-mark-tag）。
 * 自行拍摄时间/地点、转载来源为平台选填，本轮只点主选项。
 */
async function applySphCreativeStatement(page, value) {
  if (isCreativeStatementNone(value)) return;
  const label = resolveSphCreativeStatementLabel(value);
  if (!label || label === "无标注" || label === "无需标注") return;

  const opened = await page.evaluate(() => {
    const app = document.querySelector("wujie-app.wujie_iframe");
    const root = app && app.shadowRoot;
    if (!root) return false;
    const trigger = root.querySelector(".post-with-mark-tag .select-display");
    if (!trigger) return false;
    trigger.click();
    return true;
  });
  if (!opened) {
    console.log("视频标注：未找到入口，跳过");
    return;
  }

  await page.waitForTimeout(300);
  const clicked = await page.evaluate((expected) => {
    const app = document.querySelector("wujie-app.wujie_iframe");
    const root = app && app.shadowRoot;
    if (!root) return false;
    const options = Array.from(root.querySelectorAll(".mark-tag-option"));
    const target = options.find((item) => {
      const main = item.querySelector(".option-main");
      return String((main && main.textContent) || "").trim() === expected;
    });
    if (!target) return false;
    target.click();
    return true;
  }, label);
  if (!clicked) {
    console.warn(`视频标注：未找到选项「${label}」，跳过`);
    return;
  }
  console.log(`[sph][mark-tag] 已选择：${label}`);
  await page.waitForTimeout(400);
}

function revealSphVerificationWindow(window) {
  try {
    return revealPublishVerificationWindow(window);
  } catch (error) {
    console.warn("[sph] 显示视频号验证窗口失败:", error?.message || error);
    return false;
  }
}

async function waitSphUploadProcessing(page) {
  await pollPageUntil(
    page,
    () => {
      const app = document.querySelector("wujie-app.wujie_iframe");
      if (!app || !app.shadowRoot) return false;
      const tag = app.shadowRoot.querySelector(".tag-inner");
      return !!(tag && tag.textContent.trim() === "删除");
    },
    WAIT_UPLOAD_PROCESSING_MS,
    2000,
    "等待视频处理超时（未出现「删除」标签）"
  );
  throwIfPublishCanceled(page);
  await page.waitForTimeout(2000);
}

async function submitAndConfirmSph(
  page,
  data,
  window,
  event,
  task,
  { isDraftMode, onBeforeSubmit, onSubmitTrace } = {},
) {
  let submitTrace = null;
  const actionLabel = isDraftMode ? "保存草稿" : "发表";
  try {
    await clickSphPublish(page, isDraftMode, () => {
      submitTrace = observeSphSubmitRequests(page);
      onSubmitTrace?.(submitTrace);
      task.setSubmissionTraceProvider?.(() => submitTrace.snapshot());
      onBeforeSubmit?.();
      task.markSubmitted?.();
    });
    console.log(`[sph] 已点击${actionLabel}，等待平台确认`);
    const confirmationTimeoutMs = resolveSphPublishConfirmationTimeoutMs({
      publishTimeoutMs: data.publishTimeoutMs,
    });
    console.log(
      `[sph] ${actionLabel}确认最长等待 ${Math.round(confirmationTimeoutMs / 1000)} 秒`,
    );
    const confirmation = await waitForSphPublishConfirmation(page, {
      isDraftMode,
      publishTimeoutMs: data.publishTimeoutMs,
      submitTrace,
      onSnapshot: (snapshot, meta) => {
        if (!snapshot) return;
        task.setSnapshot?.(snapshot);
        console.log(
          `[sph] ${actionLabel}确认状态: ${snapshot.state}，已等待 ${Math.round(
            meta.elapsedMs / 1000,
          )} 秒，提示=${JSON.stringify(snapshot.messages || [])}，弹窗=${JSON.stringify(
            snapshot.dialogs || [],
          )}`,
        );
        if (snapshot.state !== "verification_required") return;

        const windowShown = revealSphVerificationWindow(window);
        const message = `视频号账号 ${data.phone || data.partition || ""} 需要完成安全验证，请在弹出的视频号窗口中处理`;
        try {
          event.reply("puppeteerFile-reply", {
            ...data,
            status: "verification_required",
            code: "sph_verification_required",
            message: windowShown
              ? message
              : `${message}（窗口显示失败，请手动打开视频号发布窗口）`,
            verificationRequired: true,
          });
        } catch (error) {
          console.warn("[sph] 推送验证状态失败:", error?.message || error);
        }
      },
    });
    return confirmation;
  } finally {
    submitTrace?.stop();
  }
}

async function fallbackLinkFailureToDraft(
  page,
  data,
  window,
  event,
  error,
  task,
  { onBeforeSubmit, onSubmitTrace } = {},
) {
  const detail =
    (error && error.message) ||
    (typeof error === "string" ? error : String(error));
  try {
    // 链接在表单前半段填写；失败时仍需等待视频处理完成后才能可靠保存草稿。
    await waitSphUploadProcessing(page);
    const confirmation = await submitAndConfirmSph(page, data, window, event, task, {
      isDraftMode: true,
      onBeforeSubmit,
      onSubmitTrace,
    });
    console.log("✅ 视频号链接失败已确认保存草稿", JSON.stringify(confirmation));
    event.reply("puppeteerFile-done", {
      ...data,
      status: true,
      publishConfirmed: true,
      outcome: "draft_saved",
      publishMode: "draft",
      publishToDraft: true,
      needsAttention: true,
      failureStage: "video_link",
      message: `视频号链接添加失败，视频已保存为草稿：${detail}`,
    });
    maybeClosePublishWindow({ ...data, closeWindowAfterPublish: true }, window);
    return true;
  } catch (draftError) {
    const draftDetail =
      (draftError && draftError.message) || String(draftError || "未知错误");
    const wrapped = new Error(
      `视频号链接添加失败：${detail}；保存草稿也失败：${draftDetail}`,
    );
    if (draftError?.confirmationUnknown) wrapped.confirmationUnknown = true;
    if (draftError?.nonRetryable) wrapped.nonRetryable = true;
    if (draftError?.sphPublishConfirmation) {
      wrapped.sphPublishConfirmation = draftError.sphPublishConfirmation;
    }
    throw wrapped;
  }
}

export default async function (page, data, window, event, _onFinish, task = {}) {
  const isDraftMode =
    data.publishMode === "draft" || data.publishToDraft === true;
  let publishSubmitted = false;
  let activeSubmitTrace = null;
  const stage = (value, options) => task.setStage?.(value, options);

  const reportFailure = async (failureStage, e) => {
    if (task.signal?.aborted) return;
    const confirmationUnknown = e?.confirmationUnknown === true || publishSubmitted;
    const detail =
      e?.verificationRequired === true
        ? `视频号账号 ${data.phone || data.partition || ""} 验证未完成，请先核验平台作品，确认未发表后再重试`
        : confirmationUnknown
          ? e?.code === "publish_confirmation_failed" && e?.message
            ? `${e.message}（请到视频号动态管理核验，勿重复发表）`
            : "视频号已点击发表，但在确认窗口内未收到最终结果，请到视频号动态管理核验，勿重复发表"
          : (e && e.message) || String(e);
    console.error(`❌ 视频号${failureStage}:`, e);
    const pageSnapshot =
      e?.sphPageSnapshot ||
      e?.sphPublishConfirmation ||
      (await inspectSphPublishConfirmation(page, {
        isDraftMode,
        submitTrace: activeSubmitTrace,
      }).catch(() => null));
    const submissionTrace = activeSubmitTrace?.snapshot();
    if (submissionTrace) {
      console.info("[sph] 发布提交诊断:", JSON.stringify(submissionTrace));
    }
    const diagnostic = await capturePublishFailureDiagnostics({
      page,
      data,
      stage: failureStage,
      error: e,
      pageSnapshot,
      submissionTrace,
      fullPage: e?.code === "publish_confirmation_timeout",
    });
    event.reply("puppeteerFile-done", {
      ...data,
      status: false,
      message: detail.length > 400 ? `${detail.slice(0, 400)}…` : detail || "上传失败",
      diagnostic,
      nonRetryable: e?.nonRetryable === true || publishSubmitted,
      verificationRequired: e?.verificationRequired === true,
      confirmationUnknown,
      confirmationWaitedMs: e?.waitedMs || 0,
    });
  };

  console.log(data);
  await page.waitForTimeout(1000 * 5);
  try {
    stage("等待视频上传控件");
    const sel = 'wujie-app.wujie_iframe >>> input[type="file"]';

    const uploadInput = await page.waitForSelector(sel, {
      timeout: WAIT_SELECTOR_APPEAR_MS,
    });
    if (!uploadInput) throw new Error("上传 input 不存在");
    stage("选择视频文件");
    await uploadInput.uploadFile(path.resolve(data.filePath));
    await uploadInput.evaluate((el) => {
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
  } catch (err) {
    await reportFailure("文件上传失败", new Error(`视频号文件上传失败：${err?.message || err}`));
    return;
  }

  try {
    stage("填写标题和描述");
    const titleInput = await page.waitForSelector(
      "wujie-app.wujie_iframe >>> .post-desc-box .input-editor",
      { timeout: WAIT_SELECTOR_APPEAR_MS }
    );
    // 传统input/textarea的操作
    await titleInput.click();
    await page.keyboard.type(data.data.bt1 + " " + data.data.bq, { delay: 50 });
    const shortTitle = (data.data.bt2Filled || "").trim();
    if (shortTitle) {
      const sel2 =
        'wujie-app.wujie_iframe >>> input[placeholder="填写短标题有机会获得更多流量"]';
      const uploadInput2 = await page.waitForSelector(sel2, {
        timeout: WAIT_SELECTOR_APPEAR_MS,
      });
      await uploadInput2.click();
      let newBt = shortTitle.replace(/[，。、\/,;:!?'"()\[\]{}<>]/g, " ");
      await page.keyboard.type(newBt, { delay: 50 });
    } else {
      console.log("视频号短标题未填写，跳过");
    }
  } catch (err) {
    await reportFailure(
      "填写发布内容失败",
      new Error(`视频号填写发布内容失败：${err?.message || err}`),
    );
    return;
  }

  try {
    const link = resolveVideoLinkOption("视频号", data.publishOptions);
    if (link && link.enabled === true) {
      stage("添加视频链接");
      try {
        const selectedLink = await attachSphVideoLink(page, link);
        console.log(
          `[sph][link] 已添加 ${selectedLink.type} ${selectedLink.value}: ${
            selectedLink.label || ""
          }`
        );
      } catch (linkError) {
        console.error("[sph][link] 添加链接失败:", linkError);
        const handled = await fallbackLinkFailureToDraft(
          page,
          data,
          window,
          event,
          linkError,
          task,
          {
            onBeforeSubmit: () => {
              publishSubmitted = true;
            },
            onSubmitTrace: (trace) => {
              activeSubmitTrace = trace;
            },
          },
        );
        if (handled) return;
      }
    }

    stage("设置视频标注和原创声明");
    try {
      await applySphCreativeStatement(
        page,
        data.data && data.data.creativeStatement
      );
    } catch (markError) {
      console.warn(
        "视频标注选择未完成:",
        markError && markError.message ? markError.message : markError
      );
    }

    await tryDeclareOriginal(page);
    stage("等待视频上传和预览");
    await waitSphUploadProcessing(page);
    stage("设置地理位置");
    await applySphLocation(page, data);

    // 所有表单项（包括商品、位置）完成后，校验按钮可用态再提交并等待平台确认。
    stage("定位发布按钮");
    const confirmation = await submitAndConfirmSph(page, data, window, event, task, {
      isDraftMode,
      onBeforeSubmit: () => {
        publishSubmitted = true;
      },
      onSubmitTrace: (trace) => {
        activeSubmitTrace = trace;
      },
    });
    console.log(
      isDraftMode ? "✅ 视频号已确认保存草稿成功" : "✅ 视频号已确认视频发表成功",
      JSON.stringify(confirmation),
    );
    event.reply("puppeteerFile-done", {
      ...data,
      status: true,
      publishConfirmed: true,
      message: isDraftMode ? "保存草稿成功" : "发布成功",
    });
    maybeClosePublishWindow(data, window);
  } catch (err) {
    await reportFailure("发布失败", err);
  }
}
