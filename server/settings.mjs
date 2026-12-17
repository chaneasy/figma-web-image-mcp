import { MODELS, ASPECT_RATIOS } from "./config.mjs";
import { readSettings, updateSettings, exportLogs } from "./diagnostics.mjs";
import { withOperationLock } from "./operation-lock.mjs";

export const settingsCapability = {
  "openai/settings": { readTool: "figma_get_settings", updateTool: "figma_update_settings" },
};
const properties = {
  defaultModel: { title: "默认模型", type: "string", enum: Object.values(MODELS),
    description: "适用于文生图和参考图。单次指定模型只对当次生效。" },
  defaultAspectRatio: { title: "默认画幅", type: "string", enum: Object.keys(ASPECT_RATIOS),
    description: "单次指定画幅或像素尺寸优先。" + Object.entries(ASPECT_RATIOS).map(([k,v]) => k + " 为 " + v.join("×")).join("，") },
  outputDirectory: { title: "默认保存目录", type: "string", maxLength: 2048,
    description: "本机绝对目录。保存时会创建并测试该目录，留空恢复项目 generated 或文档目录。" },
  historyEnabled: { title: "保留本机生成历史", type: "boolean",
    description: "保留路径、尺寸、状态和请求摘要，最多 30 天和 100 条。关闭后不再新增，也不再拦截相同请求。" },
  cacheImages: { title: "保存用于找回的 PNG 副本", type: "boolean",
    description: "仅在历史开启时生效。最多 7 天、10 张和 128 MiB。关闭不删除已有副本。" },
  enabled: { title: "记录诊断日志", type: "boolean",
    description: "仅存本机。排除提示词、图片、登录凭据和账号信息。关闭后停止新增记录。" },
  retentionDays: { title: "日志保留天数", type: "integer", minimum: 1, maximum: 30,
    description: "保留最近 1 至 30 天内的最多 500 次操作。缩短期限会清理过期记录。" },
  exportDays: { title: "导出最近几天", type: "integer", minimum: 1, maximum: 30,
    description: "从当前时间回溯，最长不超过保留期限。" },
  errorsOnly: { title: "仅导出异常", type: "boolean",
    description: "包括失败、警告及未完成的操作。排查间歇故障时，建议同时保留成功记录。" },
};
const schema = { type: "object", properties };
const layout = [
  { kind: "group", title: "图片生成", items: [
    { kind: "property", property: "defaultModel" },
    { kind: "property", property: "defaultAspectRatio" },
    { kind: "property", property: "outputDirectory" },
    { kind: "tool", tool: "figma_check_environment", description: "检查本地依赖，不联网、不上传、不消耗积分。" },
  ] },
  { kind: "group", title: "生图团队", items: [
    { kind: "tool", tool: "figma_get_current_team", description: "查看当前团队、默认团队和绑定的设计文件。" },
    { kind: "tool", tool: "figma_list_teams", description: "查看本机团队书签及设计页识别到的团队。" },
    { kind: "tool", tool: "figma_get_credits", description: "只读检查当前团队的积分信息，不生成图片。" },
  ] },
  { kind: "group", title: "历史与找回", items: [
    { kind: "property", property: "historyEnabled" }, { kind: "property", property: "cacheImages" },
    { kind: "tool", tool: "figma_generation_history", description: "查看最近生成进度及保存位置，不重新生成。" },
    { kind: "tool", tool: "figma_recover_image", description: "找回最近一次生成的本机图片，不重复扣费。" },
  ] },
  { kind: "group", title: "诊断日志", items: [
    { kind: "property", property: "enabled" }, { kind: "property", property: "retentionDays" },
  ] },
  { kind: "group", title: "日志导出", items: [
    { kind: "property", property: "exportDays" }, { kind: "property", property: "errorsOnly" },
    { kind: "tool", tool: "figma_export_logs", description: "保存为本机 JSON 文件，不上传。导出的副本由你自行管理。" },
  ] },
];

export const settingsTools = [
  {
    name: "figma_get_settings", title: "查看生图设置",
    description: "查看模型、画幅、保存目录、历史与日志设置，不访问账号或网络。",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: { type: "object", required: ["schema", "values", "layout"], properties: {
      schema: { type: "object" }, values: { type: "object" }, layout: { type: "array", items: { type: "object" } },
    } },
  },
  {
    name: "figma_update_settings", title: "更新生图设置",
    description: "修改用户指定的模型、画幅、保存目录、历史或日志选项。缩短保留期限会清理过期记录。",
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: "object", required: ["set"], additionalProperties: false,
      properties: { set: { ...schema, minProperties: 1, additionalProperties: false } } },
    outputSchema: { type: "object", required: ["values"], properties: { values: { type: "object" } } },
  },
  {
    name: "figma_export_logs", title: "导出诊断日志",
    description: "按设置导出本机脱敏 JSON 日志。可临时指定天数和是否仅导出异常。无需登录，不上传、不生图。",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, properties: {
      exportDays: properties.exportDays, errorsOnly: properties.errorsOnly,
    } },
  },
];

export async function handleSettings(name, args) {
  const info = (structuredContent, message) => ({
    structuredContent, content: [{ type: "text", text: message ?? JSON.stringify(structuredContent.values) }],
  });
  try {
    if (name === "figma_get_settings") {
      return info({ schema, values: readSettings(), layout });
    }
    if (name === "figma_update_settings") {
      if (Object.keys(args).length !== 1 || !Object.hasOwn(args, "set")) throw new Error();
      const values = await withOperationLock("settings", () => updateSettings(args.set));
      return info({ values });
    }
    if (name !== "figma_export_logs") throw new Error();
    const report = exportLogs(args);
    const skipped = report.skipped ? "跳过 " + report.skipped + " 条无法读取的记录。" : "";
    const message = "已导出最近 " + report.days + " 天的 " + report.count + " 条" +
      (report.errorsOnly ? "异常" : "") + "记录。" + skipped + "文件仅保存在本机。\n" + report.output_path;
    return info(report, message);
  } catch (error) {
    const exporting = name === "figma_export_logs";
    const message = args?.set?.outputDirectory !== undefined && error.code !== "SESSION_BUSY" ?
      "无法保存设置。请确认目录为可写的本机绝对路径，留空可恢复默认目录，并检查其他选项。" :
      error.code === "SESSION_BUSY" ? "插件正在执行另一项操作，请稍后修改设置。" :
      exporting ? "无法导出诊断日志。请检查选项、日志目录和写入权限。" :
        "无法读取或保存生图设置。请检查设置值和本地目录权限。";
    return { isError: true, content: [{ type: "text", text: message }] };
  }
}
