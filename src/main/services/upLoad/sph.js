import path from "path";
import maybeClosePublishWindow from "./closeWindow.js";
import { resolveVideoLinkOption } from "../../../shared/videoLink.js";
import {
  isCreativeStatementNone,
  resolveSphCreativeStatementLabel,
} from "../../../shared/creativeStatement.js";
import { attachSphVideoLink } from "./sphLink.js";
import { applySphLocationOrSkip } from "./sphLocation.js";
import {
  WAIT_SELECTOR_APPEAR_MS,
  isPublishPageClosedError,
  throwIfPublishCanceled,
} from "./uploadTimeouts.js";
import { capturePublishFailureDiagnostics } from "./publishDiagnostics.js";
import { revealPublishVerificationWindow } from "../publishWindowPresentation.js";
import { clickSphPublish, resolveSphPublishButtonTimeoutMs } from "./sphPublishSubmit.js";
import {
  inspectSphPublishConfirmation,
  resolveSphPublishConfirmationTimeoutMs,
  waitForSphPublishConfirmation,
} from "./sphPublishConfirmation.js";
import { observeSphSubmitRequests } from "./sphSubmitDiagnostics.js";
import { observeSphUploadTraffic, waitForSphUploadProcessing } from "./sphUploadState.js";

const NON_RETRYABLE_LINK_ERRORS = new Set([
  "invalid_video_link",
  "invalid_product_id",
  "unsupported_video_link",
]);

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

// 验证窗口会临时置顶；确认完成后恢复，避免保留窗口时一直挡住其他程序。
function restoreSphWindowLevel(window) {
  try {
    if (window && !window.isDestroyed?.()) window.setAlwaysOnTop?.(false);
  } catch (error) {
    console.warn("[sph] 恢复发布窗口层级失败:", error?.message || error);
  }
}

function wrapSphStageError(message, cause, failureStage) {
  const error = new Error(message);
  error.cause = cause;
  error.failureStage = failureStage;
  if (cause?.code) error.code = cause.code;
  if (cause?.nonRetryable) error.nonRetryable = true;
  return error;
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
  let baseline = null;
  let verificationShown = false;
  const actionLabel = isDraftMode ? "保存草稿" : "发表";
  try {
    await clickSphPublish(
      page,
      isDraftMode,
      () => {
        submitTrace = observeSphSubmitRequests(page);
        onSubmitTrace?.(submitTrace);
        task.setSubmissionTraceProvider?.(() => submitTrace.snapshot());
        onBeforeSubmit?.();
        task.markSubmitted?.();
      },
      {
        timeoutMs: resolveSphPublishButtonTimeoutMs(data.publishTimeoutMs),
        beforeClick: async () => {
          baseline = await inspectSphPublishConfirmation(page, { isDraftMode }).catch((error) => {
            console.warn("[sph] 记录点击前页面状态失败:", error?.message || error);
            return null;
          });
        },
      },
    );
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
      baseline,
      onClickIgnored: async () => {
        console.warn(`[sph] 点击${actionLabel}后页面无任何反应且未发出请求，补点一次`);
        try {
          await clickSphPublish(
            page,
            isDraftMode,
            () => {
              if (submitTrace.snapshot().events.length) {
                throw new Error("补点前已检测到提交请求");
              }
            },
            { timeoutMs: 5000, obstructionTimeoutMs: 2000 },
          );
        } catch (error) {
          throwIfPublishCanceled(page);
          if (isPublishPageClosedError(error)) throw error;
          console.warn("[sph] 未完成补点，继续等待平台确认:", error?.message || error);
        }
      },
      onSnapshot: (snapshot, meta) => {
        if (!snapshot) return;
        task.setSnapshot?.(snapshot);
        task.setStage?.(
          snapshot.state === "verification_required" ? "等待安全验证" : "等待平台发布确认",
        );
        console.log(
          `[sph] ${actionLabel}确认状态: ${snapshot.state}，已等待 ${Math.round(
            meta.elapsedMs / 1000,
          )} 秒，提示=${JSON.stringify(snapshot.messages || [])}，弹窗=${JSON.stringify(
            snapshot.dialogs || [],
          )}`,
        );
        if (snapshot.state !== "verification_required") return;

        verificationShown = true;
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
    if (verificationShown) restoreSphWindowLevel(window);
  }
}

export default async function (page, data, window, event, _onFinish, task = {}) {
  const isDraftMode =
    data.publishMode === "draft" || data.publishToDraft === true;
  let publishSubmitted = false;
  let activeSubmitTrace = null;
  let uploadTraffic = null;
  const stage = (value, options) => task.setStage?.(value, options);
  const reportUploadProgress = (progress) => task.uploadProgress?.(progress);
  const actionLabel = isDraftMode ? "保存草稿" : "发表";

  const reportFailure = async (failureStage, e) => {
    uploadTraffic?.stop();
    if (task.signal?.aborted) return;
    const confirmationUnknown = e?.confirmationUnknown === true || publishSubmitted;
    const detail =
      e?.verificationRequired === true
        ? `视频号账号 ${data.phone || data.partition || ""} 验证未完成，请先核验平台作品，确认未发表后再重试`
        : confirmationUnknown
          ? e?.code === "publish_confirmation_failed" && e?.message
            ? `${e.message}（请到视频号动态管理核验，勿重复发表）`
            : `视频号已点击${actionLabel}，但在确认窗口内未收到最终结果，请到视频号${isDraftMode ? "草稿箱" : "动态管理"}核验，勿重复${actionLabel}`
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
    uploadTraffic = observeSphUploadTraffic(page, reportUploadProgress);
    await uploadInput.uploadFile(path.resolve(data.filePath));
    await uploadInput.evaluate((el) => {
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
  } catch (err) {
    await reportFailure(
      "文件上传失败",
      wrapSphStageError(`视频号文件上传失败：${err?.message || err}`, err),
    );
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
      wrapSphStageError(`视频号填写发布内容失败：${err?.message || err}`, err),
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
        throwIfPublishCanceled(page);
        // 不带链接发表无法撤回，也不转存草稿；此时尚未提交，交由外层换新窗口重试。
        const wrapped = wrapSphStageError(
          `视频号链接添加失败，视频尚未发表：${linkError?.message || linkError}`,
          linkError,
          "添加视频链接失败",
        );
        if (NON_RETRYABLE_LINK_ERRORS.has(linkError?.code)) wrapped.nonRetryable = true;
        throw wrapped;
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
    await waitForSphUploadProcessing(page, {
      onProgress: reportUploadProgress,
      onSnapshot: (snapshot) => task.setSnapshot?.(snapshot),
    });
    uploadTraffic?.stop();
    stage("设置地理位置");
    const locationResult = await applySphLocationOrSkip(page, data);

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
      message: `${isDraftMode ? "保存草稿成功" : "发布成功"}${
        locationResult.failed ? `（位置「${locationResult.location}」添加失败，本次未带位置）` : ""
      }`,
      ...(locationResult.failed ? { locationSkipped: true } : {}),
    });
    maybeClosePublishWindow(data, window);
  } catch (err) {
    await reportFailure(err?.failureStage || "发布失败", err);
  }
}
