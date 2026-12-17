#!/usr/bin/env node
import "./runtime.mjs";
import { checkEnvironment } from "./doctor.mjs";
import readline from "node:readline";
import { selectionId, teamTools } from "./teams.mjs";
import { withProgress } from "./progress.mjs";
import { ASPECT_RATIOS, MODELS, REFERENCE_LIMITS, PLUGIN_NAME, PLUGIN_VERSION } from "./config.mjs";
import { callTool, errorResult } from "./tools.mjs";
import { settingsCapability, settingsTools } from "./settings.mjs";

const order = { type: "array", minItems: 1, maxItems: REFERENCE_LIMITS.count, uniqueItems: true,
  items: { type: "integer", minimum: 1, maximum: REFERENCE_LIMITS.count },
  description: "原图编号从 1 开始，包含全部编号且不重复。例如 [2,1,3]。" };
const recordId = {type:"string", description:"本机生成历史的 UUID。省略时按最近一条处理。"};
function localTool(name, title, description, properties = {}, required = [], destructiveHint = false) {
  return {name,title,description, annotations:{openWorldHint:false,destructiveHint},
    inputSchema:{type:"object",additionalProperties:false,properties,...(required.length && {required})}};
}
const TOOLS = [
  ...settingsTools,
  ...teamTools,
  localTool("figma_generation_history", "生成历史与进度", "查看本机生成记录、实时阶段、结果状态和保存位置。不联网，不提交生图。",
    {limit:{type:"integer",minimum:1,maximum:100,default:10},id:recordId}),
  localTool("figma_recover_image", "找回生成结果", "根据历史编号读取已验证的本机 PNG 或找回副本。可另存为新文件，不覆盖、不联网、不扣积分。",
    {id:recordId,output_path:{type:"string",description:"可选，新的本地绝对 PNG 路径。"}}),
  localTool("figma_clear_history", "清空生成历史", "仅在用户明确要求清空全部本机历史和找回副本时使用。保留用户的原始输出。",
    {confirm:{type:"boolean",const:true}},["confirm"],true),
  localTool("figma_preview_references", "预览与排序参考图", "按指定顺序返回本地缩略图及 preview_id。不上传 Figma，不生成。",
    {reference_images:{type:"array",minItems:1,maxItems:REFERENCE_LIMITS.count,items:{type:"string",minLength:1}},
      reference_order:order},["reference_images"]),
  {
    name:"figma_check_compatibility", title:"检查网页接口兼容性",
    description:"用现有登录只读访问设计页，检查身份、网页数据结构和上传上下文。附本机上次提交结果，不上传、不调用付费接口。",
    annotations:{readOnlyHint:true, openWorldHint:true},
    inputSchema:{type:"object",additionalProperties:false,properties:{}},
  },
  {
    name: "figma_check_environment",
    title: "检查生图环境与参考图",
    description: "本地预检浏览器、加密组件、图片转码、存储和设置。可按顺序传入用户指定的参考图做本地试转码。无需登录，不联网、不上传、不生图。",
    annotations: { openWorldHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: { reference_images: {
        type: "array", minItems: 1, maxItems: REFERENCE_LIMITS.count,
        items: { type: "string", minLength: 1 }, description: "可选，仅检查用户指定的本地图片绝对路径。",
      } },
    },
  },
  {
    name: "figma_login",
    description:
      "打开独立浏览器供用户手动登录。没有指定文件时，请用户在该窗口打开一个有权限的 Figma 设计文件。用户确认后再调用 figma_complete_login。",
    inputSchema: {
      type: "object",
      properties: {
        file_key: {
          type: "string",
          description: "可选。Figma 设计文件 key 或完整的 https://www.figma.com/design/ 链接。",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "figma_complete_login",
    description:
      "用户确认登录并打开设计文件后调用。成功后展示 prompt，说明图片保存到本地，不会插入 Figma 画板或修改原设计。若有 setup，展示团队、项目和文件，等用户明确确认设为默认或改选。",
    inputSchema: {
      type: "object",
      properties: {
        file_key: {
          type: "string",
          description: "可选。必须与 figma_login 使用的 file_key 一致。",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "figma_auth_status",
    description:
      "查看本地加密会话状态。verify_remote=true 时只读检查登录身份，不调用生图接口。valid 为 null 意味着无法确认。",
    inputSchema: {
      type: "object",
      properties: {
        verify_remote: {
          type: "boolean",
          default: false,
          description: "是否联网验证已保存会话仍然有效。",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "figma_generate_image",
    description:
      "用户明确要求生图或改图时直接调用。默认使用默认团队或唯一已绑定团队的设计文件，无需先列出或确认团队、项目。可用 team 单次指定已绑定团队。参考图会上传，成功会消耗 Figma AI 积分，不自动重试。",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "完整的图像生成提示词。",
        },
        selection_id: selectionId,
        team: {type:"string", minLength:1, maxLength:2048, description:"可选。仅本次使用的已绑定团队名、ID 或链接。手动选择项目时传团队 ID。"},
        project_id: {type:"string", pattern:"^[1-9][0-9]{0,24}$", description:"用户本次确认的 Figma 项目或文件夹 ID。与本地 project_dir 无关。"},
        project_confirmed: {type:"boolean",const:true,description:"仅在展示项目列表并收到用户明确确认后传 true。"},
        file_key: {type:"string",minLength:1,description:"仅本次使用的设计文件 key 或链接。已绑定文件属于所选项目时可省略。否则先列出该项目文件或向用户索取链接。"},
        aspect_ratio: {type:"string", enum:Object.keys(ASPECT_RATIOS),description:"单次画幅，与 width、height 互斥。都省略则使用默认画幅。"},
        reference_order: order,
        preview_id: {type:"string", description:"预览返回的编号，核对顺序和文件内容后才允许上传。"},
        project_dir: {type:"string", description:"当前项目绝对路径。未指定输出文件及默认目录时保存至项目 generated 目录。"},
        allow_repeat: {type:"boolean",default:false,description:"仅当用户明确授权再次付费生成相同内容时传 true。"},
        width: {
          type: "integer",
          minimum: 256,
          maximum: 2048,
          multipleOf: 8,
          description: "宽度，256 到 2048，需能被 8 整除。",
        },
        height: {
          type: "integer",
          minimum: 256,
          maximum: 2048,
          multipleOf: 8,
          description: "高度，256 到 2048，需能被 8 整除。",
        },
        model: {
          type: "string",
          enum: Object.keys(MODELS),
          description: "仅本次使用的模型。未指定时省略此参数，读取插件设置里的默认模型。",
        },
        reference_images: {
          type: "array",
          minItems: 1,
          maxItems: REFERENCE_LIMITS.count,
          items: { type: "string", minLength: 1 },
          description: "用户明确指定的本地 PNG、JPEG 或 WebP 绝对路径，按图 1、图 2 的顺序，最多 8 张。每张不超过 20 MiB，总计 60 MiB。无参考图时省略。",
        },
        output_path: {
          type: "string",
          description:
            "可选。传入当前项目内新的本地绝对 .png 路径。不会覆盖已有文件，优先于默认保存目录和项目目录。",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "figma_forget_session",
    description:
      "关闭插件管理的登录浏览器，并删除本地加密的 Figma 会话及元数据。用户要求退出、重置或重新登录时使用。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

function writeMessage(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

async function handleMessage(message) {
  const hasId = Object.prototype.hasOwnProperty.call(message, "id");
  if (!hasId) return;
  const id = message.id;
  try {
    switch (message.method) {
      case "initialize":
        writeMessage({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: message.params?.protocolVersion || "2025-06-18",
            capabilities: { tools: {}, extensions: settingsCapability, experimental: settingsCapability },
            serverInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
            instructions: "登录成功后展示 prompt，说明图片保存到本地，不会插入 Figma 画板或修改原设计。若返回 setup 或 DEFAULT_CONFIRMATION_REQUIRED，展示团队、项目和文件，等用户明确同意后才调用 figma_select_team(confirm_default=setup.confirmationId)，也可传 file_key 改选并重新展示。已有绑定时按用户明确的生图要求直接调用 figma_generate_image，无需重复确认。TEAM_REQUIRED 时只询问团队。禁止自动切换或重发付费请求。",
          },
        });
        return;
      // This stdio server uses the stateful initialize handshake. An unsupported
      // discovery probe must return Method Not Found so Codex falls back to it.
      case "ping":
        writeMessage({ jsonrpc: "2.0", id, result: {} });
        return;
      case "tools/list":
        writeMessage({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
        return;
      case "tools/call": {
        const result = await withProgress(message.params?._meta?.progressToken, writeMessage,
          () => callTool(message.params?.name, message.params?.arguments || {}));
        writeMessage({ jsonrpc: "2.0", id, result });
        return;
      }
      default:
        writeMessage({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "Method not found: " + message.method },
        });
    }
  } catch (error) {
    const expected =
      typeof error?.code === "string" &&
      error.code !== "PLUGIN_ERROR" &&
      error.code !== "UNKNOWN_TOOL";
    if (!expected) {
      process.stderr.write("[figma-web-image-mcp] MCP handler error\n");
    }
    if (message.method === "tools/call") {
      writeMessage({
        jsonrpc: "2.0",
        id,
        result: errorResult(
          error?.code || "PLUGIN_ERROR",
          String(error?.message || error),
          error?.details || {}
        ),
      });
    } else {
      writeMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: String(error?.message || error) },
      });
    }
  }
}

const args = process.argv.slice(2);
if (!args.length || (args.length === 1 && args[0] === "--stdio")) {
  startServer();
} else if (args.length === 1 && ["--version", "-v"].includes(args[0])) {
  console.log(PLUGIN_VERSION);
} else if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
  console.log([
    PLUGIN_NAME + " " + PLUGIN_VERSION + " · Figma 网页生图 MCP 服务（非官方）",
    "用法  node server/index.mjs [--stdio | --doctor | --version | --help]",
    "  --stdio     通过标准输入输出提供 MCP 服务（默认）",
    "  --doctor    检查本机环境，不登录、不生图",
    "  --version   显示版本号",
    "  --help      显示帮助",
    "请在 MCP 客户端中配置此命令。生图可能消耗 Figma AI 积分。",
  ].join("\n"));
} else if (args.length === 1 && args[0] === "--doctor") {
  const report = await checkEnvironment();
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ok ? 0 : 1;
} else {
  console.error("参数无效，请使用 node server/index.mjs --help 查看可用选项。");
  process.exitCode = 2;
}

function startServer() {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    handleMessage(message).catch(() => {
      process.stderr.write("[figma-web-image-mcp] fatal handler error\n");
    });
  });
  process.stdout.on("error", (error) => {
    if (error?.code !== "EPIPE") {
      process.stderr.write("[figma-web-image-mcp] stdout error: " + error + "\n");
    }
  });
}
