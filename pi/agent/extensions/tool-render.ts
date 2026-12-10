import type { AssistantMessage, TextContent, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { generateDiffString, getLanguageFromPath, highlightCode, keyHint, renderDiff, type AgentToolResult, type BashToolInput, type CodemodeToolDetails, type EditToolInput, type ExtensionAPI, type ExtensionContext, type Theme, type WriteToolInput } from "@earendil-works/pi-coding-agent";
import { Container, mixColors, parseColor, Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import prettier from "@prettier/sync";
import { applyEditsToNormalizedContent, normalizeToLF, stripBom } from "./vendor/edit-diff.ts";

export const HORIZONTAL_RULE = "\u2500";
export const STATUS_CIRCLE = "\u25cf";
export const PENDING_CIRCLE = "\u25cb";
const ERROR_SEPARATOR = "\u2014";
const ERROR_LIGHTENING = 0.5;
const ERROR_RED = parseColor("#ff7777");
const BASH_PREVIEW_LINES = 5;
const WRITE_PREVIEW_LINES = 10;
const CODEMODE_PREVIEW_CALLS = 8;
const CODEMODE_PREVIEW_LINES = 10;
const CODEMODE_OUTPUT_PREVIEW_LINES = 12;

interface ToolCallResult {
  status: string;
  durationMs?: number;
  startedAt?: number;
  error?: string;
  output?: string;
  diff?: string;
}

interface EditPreviewState {
  diff?: string;
  error?: string;
}

export function renderExpandHint(theme: Theme): string {
  return theme.fg("muted", " (")
    + keyHint("app.tools.expand", "to expand")
    + theme.fg("muted", ")");
}

function renderToolOutput(output: string, path: string, theme: Theme, width: number): string[] {
  const language = getLanguageFromPath(path);
  let lines = output.split("\n");
  if (language !== undefined) {
    lines = highlightCode(output, language);
  } else {
    lines = lines.map((line) => theme.fg("toolOutput", line));
  }
  return new Text(lines.join("\n"), 0, 0)
    .render(Math.max(1, width - 5))
    .map((line) => `     ${line}`);
}

export function getToolCallGroups(message: AssistantMessage, toolName: string): ToolCall[][] {
  const groups: ToolCall[][] = [];
  let currentGroup: ToolCall[] | undefined;

  for (const block of message.content) {
    if (block.type !== "toolCall") {
      continue;
    }
    if (block.name !== toolName) {
      currentGroup = undefined;
      continue;
    }
    if (currentGroup === undefined) {
      currentGroup = [];
      groups.push(currentGroup);
    }
    currentGroup.push(block as ToolCall);
  }

  return groups;
}

function renderBashCall(
  bashCall: ToolCall,
  result: ToolCallResult | undefined,
  theme: Theme,
  width: number,
): string[] {
  const args = (bashCall.arguments ?? {}) as Partial<BashToolInput>;
  const lighterError = mixColors(theme.colors.error, ERROR_RED, ERROR_LIGHTENING);
  let status = "pending";
  if (result !== undefined) {
    status = result.status;
  }

  let indicator = theme.fg("text", PENDING_CIRCLE);
  let statusText = "";
  if (status === "complete") {
    indicator = theme.fg("success", STATUS_CIRCLE);
  } else if (status === "failed") {
    indicator = theme.style(STATUS_CIRCLE, { fg: lighterError });
    let errorMessage = result?.error;
    if (result?.output !== undefined) {
      errorMessage = "failed";
    } else if (errorMessage === undefined) {
      errorMessage = "bash failed";
    }
    statusText = ` ${theme.style(`${ERROR_SEPARATOR} ${errorMessage}`, { fg: lighterError })}`;
  } else if (status !== "running") {
    statusText = ` ${theme.fg("muted", status)}`;
  }

  let elapsedMs = result?.durationMs;
  if (elapsedMs === undefined && status === "running" && result?.startedAt !== undefined) {
    elapsedMs = Date.now() - result.startedAt;
  }
  let elapsedText = "";
  if (elapsedMs !== undefined) {
    elapsedText = ` ${theme.fg("muted", `(${(elapsedMs / 1000).toFixed(1)}s)`)}`;
  }
  let outputText = "";
  if (result?.output?.trim() === "(no output)") {
    outputText = ` ${theme.fg("muted", "(no output)")}`;
  }
  let timeoutText = "";
  if (args.timeout !== undefined) {
    timeoutText = ` ${theme.fg("muted", `(timeout ${args.timeout}s)`)}`;
  }

  const commandLines = (args.command ?? "").split(/\r?\n/);
  while (commandLines.length > 1 && commandLines[commandLines.length - 1] === "") {
    commandLines.pop();
  }
  const commandPrefix = ` ${indicator} ${theme.fg("toolTitle", "bash")}`;
  if (commandLines.length === 1) {
    const label = `${commandPrefix} ${theme.fg("accent", commandLines[0] ?? "")}${statusText}${outputText}${elapsedText}${timeoutText}`;
    return [truncateToWidth(label, width)];
  }

  const lines = [`${commandPrefix} ${theme.fg("accent", commandLines[0] ?? "")}`];
  for (let index = 1; index < commandLines.length; index++) {
    lines.push(`        ${theme.fg("accent", commandLines[index] ?? "")}`);
  }
  const metadata = `${statusText}${outputText}${elapsedText}${timeoutText}`;
  if (metadata.trim() !== "") {
    lines.push(`        ${metadata.trimStart()}`);
  }
  return lines.map((line) => truncateToWidth(line, width));
}

function renderEditCall(
  editCall: ToolCall,
  result: ToolCallResult | undefined,
  theme: Theme,
  cwd: string,
  width: number,
): string {
  const pathArg = editCall.arguments?.path;
  const rawPath = typeof pathArg === "string" ? pathArg : "?";
  const resolvedPath = resolve(cwd, rawPath);
  const relativePath = relative(cwd, resolvedPath);
  let path = rawPath;
  if (!isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(`..${sep}`)) {
    path = relativePath || ".";
  }

  const lighterError = mixColors(theme.colors.error, ERROR_RED, ERROR_LIGHTENING);
  let status = "pending";
  if (result !== undefined) {
    status = result.status;
  }
  let indicator = theme.fg("text", PENDING_CIRCLE);
  let statusText = "";
  if (status === "complete") {
    indicator = theme.fg("success", STATUS_CIRCLE);
  } else if (status === "failed") {
    indicator = theme.style(STATUS_CIRCLE, { fg: lighterError });
    let errorMessage = result?.error;
    if (errorMessage === undefined) {
      errorMessage = "edit failed";
    }
    statusText = ` ${theme.style(`${ERROR_SEPARATOR} ${errorMessage}`, { fg: lighterError })}`;
  } else if (status === "running") {
    statusText = ` ${theme.fg("warning", status)}`;
  } else {
    statusText = ` ${theme.fg("muted", status)}`;
  }
  const label = ` ${indicator} ${theme.fg("toolTitle", "edit")} ${theme.fg("accent", path)}${statusText}`;
  return truncateToWidth(label, width);
}

function renderEditDiff(diff: string, width: number): string[] {
  return new Text(renderDiff(diff), 0, 0)
    .render(Math.max(1, width - 5))
    .map((line) => `    ${line}`);
}

async function computePendingEditDiff(
  path: string,
  edits: EditToolInput["edits"],
  cwd: string,
): Promise<{ diff: string } | { error: string }> {
  let original: string;
  try {
    original = await readFile(resolve(cwd, path), "utf8");
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  const { text } = stripBom(original);
  try {
    const { baseContent, newContent } = applyEditsToNormalizedContent(normalizeToLF(text), edits, path);
    return { diff: generateDiffString(baseContent, newContent).diff };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function renderWriteCall(
  writeCall: ToolCall,
  result: ToolCallResult | undefined,
  theme: Theme,
  cwd: string,
  width: number,
): string {
  const pathArg = writeCall.arguments?.path;
  const rawPath = typeof pathArg === "string" ? pathArg : "?";
  const resolvedPath = resolve(cwd, rawPath);
  const relativePath = relative(cwd, resolvedPath);
  let path = rawPath;
  if (!isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(`..${sep}`)) {
    path = relativePath || ".";
  }

  const lighterError = mixColors(theme.colors.error, ERROR_RED, ERROR_LIGHTENING);
  let status = "pending";
  if (result !== undefined) {
    status = result.status;
  }
  let indicator = theme.fg("text", PENDING_CIRCLE);
  let statusText = "";
  if (status === "complete") {
    indicator = theme.fg("success", STATUS_CIRCLE);
  } else if (status === "failed") {
    indicator = theme.style(STATUS_CIRCLE, { fg: lighterError });
    let errorMessage = result?.error;
    if (errorMessage === undefined) {
      errorMessage = "write failed";
    }
    statusText = ` ${theme.style(`${ERROR_SEPARATOR} ${errorMessage}`, { fg: lighterError })}`;
  } else if (status === "running") {
    statusText = ` ${theme.fg("warning", status)}`;
  } else {
    statusText = ` ${theme.fg("muted", status)}`;
  }
  const label = ` ${indicator} ${theme.fg("toolTitle", "write")} ${theme.fg("accent", path)}${statusText}`;
  return truncateToWidth(label, width);
}

function renderReadCall(
  readCall: ToolCall,
  result: ToolCallResult | undefined,
  theme: Theme,
  cwd: string,
  width: number,
): string {
  const args = readCall.arguments as { path?: unknown; offset?: number | null; limit?: number | null };
  const rawPath = typeof args.path === "string" ? args.path : "?";
  const resolvedPath = resolve(cwd, rawPath);
  const relativePath = relative(cwd, resolvedPath);

  let path = rawPath;
  if (!isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(`..${sep}`)) {
    path = relativePath || ".";
  }

  const startLine = args.offset ?? 1;
  let lineRange = "";
  if (args.offset != null || args.limit != null) {
    lineRange = ` lines ${startLine}..`;
    if (args.limit != null) {
      lineRange = ` lines ${startLine}..${startLine + args.limit - 1}`;
    }
  }

  const lighterError = mixColors(theme.colors.error, ERROR_RED, ERROR_LIGHTENING);
  let status = "pending";
  if (result !== undefined) {
    status = result.status;
  }

  let indicator = theme.fg("text", PENDING_CIRCLE);
  let statusText = "";
  if (status === "complete") {
    indicator = theme.fg("success", STATUS_CIRCLE);
  } else if (status === "failed") {
    indicator = theme.style(STATUS_CIRCLE, { fg: lighterError });
    let errorMessage = result?.error;
    if (errorMessage === undefined) {
      errorMessage = "read failed";
    }
    statusText = ` ${theme.style(`${ERROR_SEPARATOR} ${errorMessage}`, { fg: lighterError })}`;
  } else if (status === "running") {
    statusText = ` ${theme.fg("warning", status)}`;
  } else {
    statusText = ` ${theme.fg("muted", status)}`;
  }
  const label = ` ${indicator} ${theme.fg("toolTitle", "read")} ${theme.fg("accent", path)}${theme.fg("dim", lineRange)}${statusText}`;
  return truncateToWidth(label, width);
}

class BashRow implements Component {
  private result: ToolCallResult | undefined;
  expanded = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private onTick: (() => void) | undefined;
  private cachedWidth: number | undefined;
  private cachedExpanded: boolean | undefined;
  private cachedLines: string[] | undefined;
  private cachedOutput: string | undefined;
  private cachedOutputWidth: number | undefined;
  private cachedOutputColor: string | undefined;
  private cachedOutputLines: string[] | undefined;

  constructor(public call: ToolCall, public theme: Theme) {}

  updateCall(args: ToolCall["arguments"], theme: Theme, onTick?: () => void) {
    if (this.call.arguments !== args || this.theme !== theme) {
      this.call = { ...this.call, arguments: args };
      this.theme = theme;
      this.invalidate();
    }
    if (onTick === undefined) {
      this.stopTimer();
      return;
    }
    if (this.result?.startedAt === undefined) {
      this.result = { ...this.result, status: "running", startedAt: Date.now() };
      this.invalidate();
    }
    this.startTimer(onTick);
  }

  setResult(result: AgentToolResult<unknown>, isPartial: boolean, isError: boolean, durationMs?: number) {
    const status = isPartial ? "running" : isError ? "failed" : "complete";
    const previous = this.result;
    const startedAt = previous?.startedAt;
    const bashResult: ToolCallResult = { status };
    if (isPartial) {
      if (startedAt !== undefined) {
        bashResult.startedAt = startedAt;
      }
    } else {
      const elapsed = durationMs ?? previous?.durationMs ?? (startedAt === undefined ? undefined : Date.now() - startedAt);
      if (elapsed !== undefined) {
        bashResult.durationMs = elapsed;
      }
      this.stopTimer();
    }

    const output = result.content
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("\n");
    if (output !== "") {
      bashResult.output = output;
    }
    if (isError) {
      const error = output.split(/\r?\n/).find((line) => line.trim() !== "")?.trim();
      if (error !== undefined) {
        bashResult.error = error;
      }
    }
    this.result = bashResult;
    this.invalidate();
  }

  private startTimer(onTick: () => void) {
    this.onTick = onTick;
    if (this.timer === undefined) {
      this.timer = setInterval(() => {
        this.invalidate();
        this.onTick?.();
      }, 100);
    }
  }

  stopTimer() {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.onTick = undefined;
  }

  invalidate() {
    this.cachedLines = undefined;
  }

  render(width: number): string[] {
    if (this.result?.status !== "running" && this.cachedLines !== undefined
      && this.cachedWidth === width && this.cachedExpanded === this.expanded) {
      return this.cachedLines;
    }

    const lines = renderBashCall(this.call, this.result, this.theme, width);
    if (this.result?.output) {
      // Preserve leading output indentation.
      const output = this.result.output.replace(/(?:\r?\n)+$/, "");
      if (output.trim() !== "" && output !== "(no output)") {
        const color = this.theme.getFgAnsi("toolOutput");
        if (this.cachedOutputLines === undefined || this.cachedOutput !== output
          || this.cachedOutputWidth !== width || this.cachedOutputColor !== color) {
          this.cachedOutputLines = renderToolOutput(output, "", this.theme, width);
          this.cachedOutput = output;
          this.cachedOutputWidth = width;
          this.cachedOutputColor = color;
        }
        const outputLines = this.cachedOutputLines;
        if (this.expanded) {
          lines.push(...outputLines);
        } else {
          const hiddenLines = outputLines.length - BASH_PREVIEW_LINES;
          if (hiddenLines > 0) {
            lines.push(
              this.theme.fg("muted", `     ... ${hiddenLines} earlier lines`) + renderExpandHint(this.theme),
            );
          }
          lines.push(...outputLines.slice(-BASH_PREVIEW_LINES));
        }
      }
    }
    this.cachedWidth = width;
    this.cachedExpanded = this.expanded;
    this.cachedLines = lines;
    return lines;
  }
}

class ReadRow implements Component {
  private result: ToolCallResult | undefined;
  expanded = false;
  private cachedWidth: number | undefined;
  private cachedExpanded: boolean | undefined;
  private cachedLines: string[] | undefined;

  constructor(public call: ToolCall, public theme: Theme, public cwd: string) {}

  setResult(result: AgentToolResult<unknown>, isPartial: boolean, isError: boolean) {
    const status = isPartial ? "running" : isError ? "failed" : "complete";
    const output = result.content
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("\n");
    const readResult: ToolCallResult = { status };
    if (isError) {
      const error = output.split(/\r?\n/).find((line) => line.trim() !== "")?.trim();
      if (error !== undefined) {
        readResult.error = error;
      }
    } else if (output !== "") {
      readResult.output = output;
    }
    this.result = readResult;
    this.invalidate();
  }

  invalidate() {
    this.cachedLines = undefined;
  }

  render(width: number): string[] {
    if (this.cachedLines !== undefined && this.cachedWidth === width && this.cachedExpanded === this.expanded) {
      return this.cachedLines;
    }

    const lines = [renderReadCall(this.call, this.result, this.theme, this.cwd, width)];
    if (this.expanded && this.result?.output) {
      const path = (this.call.arguments as { path?: string }).path ?? "";
      lines.push(...renderToolOutput(this.result.output, path, this.theme, width));
    }
    this.cachedWidth = width;
    this.cachedExpanded = this.expanded;
    this.cachedLines = lines;
    return lines;
  }
}

class WriteRow implements Component {
  private result: ToolCallResult | undefined;
  expanded = false;
  private cachedWidth: number | undefined;
  private cachedExpanded: boolean | undefined;
  private cachedLines: string[] | undefined;

  constructor(public call: ToolCall, public theme: Theme, public cwd: string) {}

  updateCall(args: ToolCall["arguments"], theme: Theme, cwd: string, onPreview?: () => void) {
    if (this.call.arguments !== args || this.theme !== theme || this.cwd !== cwd) {
      this.call = { ...this.call, arguments: args };
      this.theme = theme;
      this.cwd = cwd;
      this.invalidate();
    }
    onPreview?.();
  }

  setResult(result: AgentToolResult<unknown>, isPartial: boolean, isError: boolean) {
    const status = isPartial ? "running" : isError ? "failed" : "complete";
    const writeResult: ToolCallResult = { status };
    if (isError) {
      const output = result.content
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("\n");
      const error = output.split(/\r?\n/).find((line) => line.trim() !== "")?.trim();
      if (error !== undefined) {
        writeResult.error = error;
      }
    }
    this.result = writeResult;
    this.invalidate();
  }

  invalidate() {
    this.cachedLines = undefined;
  }

  render(width: number): string[] {
    if (this.cachedLines !== undefined && this.cachedWidth === width && this.cachedExpanded === this.expanded) {
      return this.cachedLines;
    }

    const lines = [renderWriteCall(this.call, this.result, this.theme, this.cwd, width)];
    const { content, path } = this.call.arguments ?? {};
    if (typeof content === "string" && content !== "") {
      const contentLines = content.split(/\r?\n/);
      while (contentLines.length > 1 && contentLines[contentLines.length - 1] === "") {
        contentLines.pop();
      }

      const hiddenLines = contentLines.length - WRITE_PREVIEW_LINES;
      const visibleLines = this.expanded ? contentLines : contentLines.slice(0, WRITE_PREVIEW_LINES);
      const outputPath = typeof path === "string" ? path : "";
      lines.push(...renderToolOutput(visibleLines.join("\n"), outputPath, this.theme, width));
      if (!this.expanded && hiddenLines > 0) {
        lines.push(
          this.theme.fg("muted", `     ... ${hiddenLines} more lines`) + renderExpandHint(this.theme),
        );
      }
    }
    this.cachedWidth = width;
    this.cachedExpanded = this.expanded;
    this.cachedLines = lines;
    return lines;
  }
}

class EditRow implements Component {
  private result: ToolCallResult | undefined;
  expanded = false;
  private preview: EditPreviewState | undefined;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;

  constructor(public call: ToolCall, public theme: Theme, public cwd: string) {}

  async updateCall(args: ToolCall["arguments"], theme: Theme, cwd: string, onPreview?: () => void) {
    if (this.call.arguments !== args || this.theme !== theme || this.cwd !== cwd) {
      this.call = { ...this.call, arguments: args };
      this.theme = theme;
      this.cwd = cwd;
      this.invalidate();
    }
    if (onPreview !== undefined && this.preview === undefined) {
      this.preview = {};
      const { path, edits } = args as EditToolInput;
      this.preview = await computePendingEditDiff(path, edits, cwd);
      this.invalidate();
      onPreview();
    }
  }

  setResult(result: AgentToolResult<unknown>, isPartial: boolean, isError: boolean) {
    const status = isPartial ? "running" : isError ? "failed" : "complete";
    const editResult: ToolCallResult = { status };
    if (isError) {
      const output = result.content
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("\n");
      const error = output.split(/\r?\n/).find((line) => line.trim() !== "")?.trim();
      if (error !== undefined) {
        editResult.error = error;
      }
    } else {
      const details = result.details as { diff?: string } | undefined;
      if (details?.diff !== undefined) {
        editResult.diff = details.diff;
      }
    }
    this.result = editResult;
    this.invalidate();
  }

  invalidate() {
    this.cachedLines = undefined;
  }

  render(width: number): string[] {
    if (this.cachedLines !== undefined && this.cachedWidth === width) {
      return this.cachedLines;
    }

    const lines = [renderEditCall(this.call, this.result, this.theme, this.cwd, width)];
    const diff = this.result?.diff ?? this.preview?.diff;
    if (this.result?.status !== "failed" && diff !== undefined && diff !== "") {
      lines.push(...renderEditDiff(diff, width));
    }
    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }
}

interface CodemodeChildRow extends Component {
  expanded: boolean;
  setResult(result: AgentToolResult<unknown>, isPartial: boolean, isError: boolean, durationMs?: number): void;
  stopTimer?(): void;
}

interface CodemodeChild {
  call: ToolCall;
  row?: CodemodeChildRow;
}

type CodemodePreviewCache = {
  source: string;
  width: number;
  theme: Theme;
  lines: string[];
};

type CodemodeRow = {
  call: ToolCall;
  theme: Theme;
  cwd: string;
  expanded: boolean;
  children: CodemodeChild[];
  formattedScript?: string;
  cachedScriptPreview?: CodemodePreviewCache;
  cachedOutputPreview?: CodemodePreviewCache;
  invalidate?: () => void;
};

type ToolGroupMessage = AssistantMessage | ToolResultMessage;

function renderCodemodeSummary(summary: CodemodeToolDetails["calls"][number], theme: Theme, expanded: boolean): Component {

  let indicator = theme.fg("text", PENDING_CIRCLE);
  if (summary.status === "ok") {
    indicator = theme.fg("success", STATUS_CIRCLE);
  } else if (summary.status === "error") {
    const lighterError = mixColors(theme.colors.error, ERROR_RED, ERROR_LIGHTENING);
    indicator = theme.style(STATUS_CIRCLE, { fg: lighterError });
  } else if (summary.status === "cancelled") {
    indicator = theme.fg("muted", PENDING_CIRCLE);
  }

  let line = ` ${indicator} ${theme.fg("toolTitle", summary.name)}`;
  if (summary.status === "cancelled") {
    line += ` ${theme.fg("muted", "cancelled")}`;
  }

  if (summary.durationMs !== undefined) {
    const elapsed = summary.durationMs < 1000
      ? `${Math.round(summary.durationMs)}ms` : `${(summary.durationMs / 1000).toFixed(1)}s`;
    line += ` ${theme.fg("muted", `(${elapsed})`)}`;
  }

  if (summary.cost !== undefined) {
    line += ` ${theme.fg("muted", `$${summary.cost.toPrecision(2)}`)}`;
  }

  if (summary.args && summary.args !== "{}") {
    line += ` ${theme.fg("accent", summary.args)}`;
  }

  if (expanded) {
    const error = summary.error?.split("\n").map((part) => `     ${theme.fg("error", part)}`).join("\n");
    return new Text(error ? `${line}\n${error}` : line, 0, 0);
  }

  return {
    invalidate() {},
    render(width: number) {
      return [truncateToWidth(line, width)];
    },
  };
}

export default function (pi: ExtensionAPI) {
  const readGroups: ReadRow[][] = [];
  const bashGroups: BashRow[][] = [];
  const writeGroups: WriteRow[][] = [];
  const editGroups: EditRow[][] = [];
  const codemodeGroups: CodemodeRow[][] = [];

  const getReadRow = (toolCallId: string): ReadRow | undefined =>
    readGroups.flat().find((row) => row.call.id === toolCallId);

  const updateReadGroups = (message: ToolGroupMessage, ctx: ExtensionContext) => {
    if (message.role === "toolResult") {
      if (message.toolName === "read") {
        const row = getReadRow(message.toolCallId);
        row?.setResult({ content: message.content, details: message.details }, false, message.isError);
      }
      return;
    }
    let group: ReadRow[] | undefined;
    for (const block of message.content) {
      if (block.type !== "toolCall") {
        continue;
      }
      if (block.name !== "read") {
        group = undefined;
        continue;
      }
      if (group === undefined) {
        group = readGroups.find((members) => members[0]?.call.id === block.id);
        if (group === undefined) {
          group = [];
          readGroups.push(group);
        }
      }
      if (!group.some((row) => row.call.id === block.id)) {
        group.push(new ReadRow(block, ctx.ui.theme, ctx.cwd));
      }
    }
  };

  const getWriteRow = (toolCallId: string): WriteRow | undefined =>
    writeGroups.flat().find((row) => row.call.id === toolCallId);

  const updateWriteGroups = (message: ToolGroupMessage, ctx: ExtensionContext) => {
    if (message.role === "toolResult") {
      if (message.toolName === "write") {
        const row = getWriteRow(message.toolCallId);
        row?.setResult({ content: message.content, details: message.details }, false, message.isError);
      }
      return;
    }
    let group: WriteRow[] | undefined;
    for (const block of message.content) {
      if (block.type !== "toolCall") {
        continue;
      }
      if (block.name !== "write") {
        group = undefined;
        continue;
      }
      if (group === undefined) {
        group = writeGroups.find((members) => members[0]?.call.id === block.id);
        if (group === undefined) {
          group = [];
          writeGroups.push(group);
        }
      }
      if (!group.some((row) => row.call.id === block.id)) {
        group.push(new WriteRow(block, ctx.ui.theme, ctx.cwd));
      }
    }
  };

  const getEditRow = (toolCallId: string): EditRow | undefined =>
    editGroups.flat().find((row) => row.call.id === toolCallId);

  const updateEditGroups = (message: ToolGroupMessage, ctx: ExtensionContext) => {
    if (message.role === "toolResult") {
      if (message.toolName === "edit") {
        const row = getEditRow(message.toolCallId);
        row?.setResult({ content: message.content, details: message.details }, false, message.isError);
      }
      return;
    }
    let group: EditRow[] | undefined;
    for (const block of message.content) {
      if (block.type !== "toolCall") {
        continue;
      }
      if (block.name !== "edit") {
        group = undefined;
        continue;
      }
      if (group === undefined) {
        group = editGroups.find((members) => members[0]?.call.id === block.id);
        if (group === undefined) {
          group = [];
          editGroups.push(group);
        }
      }
      if (!group.some((row) => row.call.id === block.id)) {
        group.push(new EditRow(block, ctx.ui.theme, ctx.cwd));
      }
    }
  };

  const getBashRow = (toolCallId: string): BashRow | undefined =>
    bashGroups.flat().find((row) => row.call.id === toolCallId);

  const updateBashGroups = (message: ToolGroupMessage, ctx: ExtensionContext) => {
    if (message.role === "toolResult") {
      if (message.toolName === "bash") {
        const row = getBashRow(message.toolCallId);
        row?.setResult({ content: message.content, details: message.details }, false, message.isError, message.durationMs);
      }
      return;
    }
    let group: BashRow[] | undefined;
    for (const block of message.content) {
      if (block.type !== "toolCall") {
        continue;
      }
      if (block.name !== "bash") {
        group = undefined;
        continue;
      }
      if (group === undefined) {
        group = bashGroups.find((members) => members[0]?.call.id === block.id);
        if (group === undefined) {
          group = [];
          bashGroups.push(group);
        }
      }
      if (!group.some((row) => row.call.id === block.id)) {
        group.push(new BashRow(block, ctx.ui.theme));
      }
    }
  };

  const getCodemodeRow = (toolCallId: string): CodemodeRow | undefined =>
    codemodeGroups.flat().find((row) => row.call.id === toolCallId);

  const updateCodemodeGroups = (message: ToolGroupMessage, ctx: ExtensionContext) => {
    if (message.role === "toolResult") {
      if (message.toolName !== "codemode" || message.nestedCalls === undefined) {
        return;
      }
      const parent = getCodemodeRow(message.toolCallId);
      if (parent === undefined) {
        return;
      }
      const { theme, cwd } = parent;
      for (const saved of message.nestedCalls.calls) {
        if (saved.arguments === undefined || saved.status === "unfinished") {
          continue;
        }
        const call: ToolCall = {
          type: "toolCall",
          id: saved.id,
          name: saved.name,
          arguments: saved.arguments,
        };
        let row: CodemodeChildRow;
        switch (call.name) {
          case "read":
            row = new ReadRow(call, theme, cwd);
            break;
          case "bash":
            row = new BashRow(call, theme);
            break;
          case "write":
            row = new WriteRow(call, theme, cwd);
            break;
          case "edit":
            row = new EditRow(call, theme, cwd);
            break;
          default:
            continue;
        }
        const content: TextContent[] = saved.error === undefined ? [] : [{ type: "text", text: saved.error }];
        row.setResult({ content, details: undefined }, false, saved.status === "error", saved.durationMs);
        parent.children.push({ call, row });
      }
      return;
    }

    for (const calls of getToolCallGroups(message, "codemode")) {
      let group = codemodeGroups.find((members) => members[0]?.call.id === calls[0]?.id);
      if (group === undefined) {
        group = [];
        codemodeGroups.push(group);
      }
      for (const call of calls) {
        if (!group.some((row) => row.call.id === call.id)) {
          group.push({ call, theme: ctx.ui.theme, cwd: ctx.cwd, expanded: false, children: [] });
        }
      }
    }
  };

  const clearBashTimers = () => {
    for (const group of bashGroups) {
      for (const row of group) {
        row.stopTimer();
      }
    }
    for (const group of codemodeGroups) {
      for (const parent of group) {
        for (const { row } of parent.children) {
          row?.stopTimer?.();
        }
      }
    }
  };

  const groupToolCalls = (message: ToolGroupMessage, ctx: ExtensionContext) => {
    updateReadGroups(message, ctx);
    updateWriteGroups(message, ctx);
    updateEditGroups(message, ctx);
    updateBashGroups(message, ctx);
    updateCodemodeGroups(message, ctx);
  };

  const restoreToolCallGroups = (ctx: ExtensionContext) => {
    clearBashTimers();
    readGroups.length = 0;
    bashGroups.length = 0;
    writeGroups.length = 0;
    editGroups.length = 0;
    codemodeGroups.length = 0;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) {
        groupToolCalls(entry.message, ctx);
      }
    }
  };

  pi.on("session_start", (_event, ctx) => {
    restoreToolCallGroups(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    restoreToolCallGroups(ctx);
  });

  pi.on("session_shutdown", clearBashTimers);

  pi.on("message_update", (event, ctx) => {
    if (event.message.role === "assistant") {
      updateReadGroups(event.message, ctx);
      updateWriteGroups(event.message, ctx);
      updateEditGroups(event.message, ctx);
      updateBashGroups(event.message, ctx);
      updateCodemodeGroups(event.message, ctx);
    }
  });

  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant") {
      return;
    }

    groupToolCalls(event.message, ctx);
  });

  pi.on("tool_execution_start", async (event) => {
    if (event.parentToolCallId === undefined) {
      return;
    }
    const parent = getCodemodeRow(event.parentToolCallId);
    if (parent === undefined) {
      return;
    }
    const call: ToolCall = {
      type: "toolCall",
      id: event.toolCallId,
      name: event.toolName,
      arguments: event.args ?? {},
    };
    const child: CodemodeChild = { call };
    parent.children.push(child);
    if (call.name === "read") {
      child.row = new ReadRow(call, parent.theme, parent.cwd);
    } else if (call.name === "bash") {
      child.row = new BashRow(call, parent.theme);
      parent.invalidate?.();
    } else if (call.name === "write") {
      const row = new WriteRow(call, parent.theme, parent.cwd);
      child.row = row;
      row.updateCall(call.arguments, parent.theme, parent.cwd, parent.invalidate);
    } else if (call.name === "edit") {
      const row = new EditRow(call, parent.theme, parent.cwd);
      child.row = row;
      await row.updateCall(call.arguments, parent.theme, parent.cwd, parent.invalidate);
    }
  });

  pi.on("tool_execution_update", (event) => {
    if (event.parentToolCallId === undefined) {
      return;
    }
    const parent = getCodemodeRow(event.parentToolCallId);
    const child = parent?.children.find(({ call }) => call.id === event.toolCallId);
    if (child?.row instanceof BashRow && parent !== undefined) {
      child.row.updateCall(child.call.arguments, parent.theme, parent.invalidate);
      child.row.setResult(event.partialResult, true, false);
      parent.invalidate?.();
    }
  });

  pi.on("tool_execution_end", (event) => {
    if (event.parentToolCallId === undefined) {
      const parent = getCodemodeRow(event.toolCallId);
      for (const { row } of parent?.children ?? []) {
        row?.stopTimer?.();
      }
      return;
    }
    const parent = getCodemodeRow(event.parentToolCallId);
    const child = parent?.children.find(({ call }) => call.id === event.toolCallId);
    child?.row?.setResult(event.result, false, event.isError, event.durationMs);
  });

  pi.registerToolRenderer((toolName, next) => {
    if (toolName !== "read") {
      return next();
    }

    return {
      renderShell: "self",
      renderCall(args, theme, context) {
        const readArgs = args as { path?: string; offset?: number | null; limit?: number | null };

        const fallbackCall = {
          type: "toolCall",
          id: context.toolCallId,
          name: "read",
          arguments: readArgs,
        } as ToolCall;

        const row = getReadRow(context.toolCallId);
        if (row === undefined) {
          throw new Error(`Missing read row for tool call ${context.toolCallId}`);
        }
        row.call = fallbackCall;
        row.theme = theme;
        row.cwd = context.cwd;
        row.invalidate();

        return {
          invalidate() {
            row.invalidate();
          },
          render(width: number) {
            const group = readGroups.find((members) => members.includes(row));
            if (group === undefined || group[0] !== row) {
              return [];
            }

            const lines: string[] = [];
            for (const member of group) {
              member.expanded = context.expanded;
              lines.push(...member.render(width));
            }

            if (!context.expanded) {
              lines.push(theme.fg("muted", "  ") + renderExpandHint(theme));
            }
            return [theme.fg("dim", HORIZONTAL_RULE.repeat(width)), ...lines];
          },
        };
      },

      renderResult(result, options, _theme, context) {
        const row = getReadRow(context.toolCallId);
        if (row === undefined) {
          throw new Error(`Missing read row for tool call ${context.toolCallId}`);
        }
        row.setResult(result, options.isPartial, context.isError);
        return new Text("", 0, 0);
      },
    };
  });

  pi.registerToolRenderer((toolName, next) => {
    if (toolName !== "bash") {
      return next();
    }

    return {
      renderShell: "self",
      renderCall(args, theme, context) {
        const row = getBashRow(context.toolCallId);
        if (row === undefined) {
          throw new Error(`Missing bash row for tool call ${context.toolCallId}`);
        }
        const onTick = context.executionStarted && context.isPartial ? context.invalidate : undefined;
        row.updateCall(args as BashToolInput, theme, onTick);

        return {
          invalidate() {
            row.invalidate();
          },
          render(width: number) {
            const group = bashGroups.find((members) => members.includes(row));
            if (group === undefined || group[0] !== row) {
              return [];
            }

            const lines: string[] = [];
            for (const member of group) {
              member.expanded = context.expanded;
              lines.push(...member.render(width));
            }
            return [theme.fg("dim", HORIZONTAL_RULE.repeat(width)), ...lines];
          },
        };
      },

      renderResult(result, options, _theme, context) {
        const row = getBashRow(context.toolCallId);
        if (row === undefined) {
          throw new Error(`Missing bash row for tool call ${context.toolCallId}`);
        }
        row.setResult(result, options.isPartial, context.isError, context.durationMs);
        return new Text("", 0, 0);
      },
    };
  });

  pi.registerToolRenderer((toolName, next) => {
    if (toolName !== "write") {
      return next();
    }

    return {
      renderShell: "self",
      renderCall(args, theme, context) {
        const row = getWriteRow(context.toolCallId);
        if (row === undefined) {
          throw new Error(`Missing write row for tool call ${context.toolCallId}`);
        }
        row.updateCall(args as WriteToolInput, theme, context.cwd);

        return {
          invalidate() {
            row.invalidate();
          },
          render(width: number) {
            const group = writeGroups.find((members) => members.includes(row));
            if (group === undefined || group[0] !== row) {
              return [];
            }

            const lines: string[] = [];
            for (const member of group) {
              member.expanded = context.expanded;
              lines.push(...member.render(width));
            }
            return [theme.fg("dim", HORIZONTAL_RULE.repeat(width)), ...lines];
          },
        };
      },
      renderResult(result, options, _theme, context) {
        const row = getWriteRow(context.toolCallId);
        if (row === undefined) {
          throw new Error(`Missing write row for tool call ${context.toolCallId}`);
        }
        row.setResult(result, options.isPartial, context.isError);
        return new Text("", 0, 0);
      },
    };
  });

  pi.registerToolRenderer((toolName, next) => {
    if (toolName !== "edit") {
      return next();
    }

    return {
      renderShell: "self",
      renderCall(args, theme, context) {
        const row = getEditRow(context.toolCallId);
        if (row === undefined) {
          throw new Error(`Missing edit row for tool call ${context.toolCallId}`);
        }
        const onPreview = context.argsComplete && context.isPartial ? context.invalidate : undefined;
        void row.updateCall(args as EditToolInput, theme, context.cwd, onPreview);

        return {
          invalidate() {
            row.invalidate();
          },
          render(width: number) {
            const group = editGroups.find((members) => members.includes(row));
            if (group === undefined || group[0] !== row) {
              return [];
            }

            const lines: string[] = [];
            for (const member of group) {
              lines.push(...member.render(width));
            }
            return [theme.fg("dim", HORIZONTAL_RULE.repeat(width)), ...lines];
          },
        };
      },
      renderResult(result, options, _theme, context) {
        const row = getEditRow(context.toolCallId);
        if (row === undefined) {
          throw new Error(`Missing edit row for tool call ${context.toolCallId}`);
        }
        row.setResult(result, options.isPartial, context.isError);
        return new Text("", 0, 0);
      },
    };
  });

  pi.registerToolRenderer((toolName, next) => {
    if (toolName !== "codemode") {
      return next();
    }

    const stock = next();
    const stockRenderResult = stock?.renderResult;
    if (stockRenderResult === undefined) {
      return stock;
    }

    return {
      renderShell: "self",
      renderCall(args, theme, context) {
        const parent = getCodemodeRow(context.toolCallId);
        if (parent !== undefined) {
          parent.invalidate = context.invalidate;
        }
        let code = (args as { code?: string } | undefined)?.code ?? "";
        if (parent?.formattedScript !== undefined) {
          code = parent.formattedScript;
        } else if (context.argsComplete || !context.isPartial) {
          try {
            code = prettier.format(code, { parser: "babel" });
          } catch {
            // Keep the original source visible if formatting fails.
          }
          if (parent !== undefined) {
            parent.formattedScript = code;
          }
        }
        let indicator = theme.fg("text", PENDING_CIRCLE);
        if (context.isError) {
          const lighterError = mixColors(theme.colors.error, ERROR_RED, ERROR_LIGHTENING);
          indicator = theme.style(STATUS_CIRCLE, { fg: lighterError });
        } else if (!context.isPartial) {
          indicator = theme.fg("success", STATUS_CIRCLE);
        }

        let cachedScriptPreview = parent?.cachedScriptPreview;
        return {
          invalidate() {},
          render(width: number) {
            const lines = [truncateToWidth(` ${indicator} ${theme.fg("toolTitle", "codemode")}`, width)];
            if (typeof code === "string" && code !== "" && width > 5) {
              if (cachedScriptPreview?.source !== code || cachedScriptPreview.width !== width || cachedScriptPreview.theme !== theme) {
                cachedScriptPreview = {
                  source: code,
                  width,
                  theme,
                  lines: renderToolOutput(code.replace(/\t/g, "   ").trimEnd(), "codemode.js", theme, width),
                };
                if (parent !== undefined) {
                  parent.cachedScriptPreview = cachedScriptPreview;
                }
              }
              const script = cachedScriptPreview.lines;
              const shown = context.expanded ? script : script.slice(0, CODEMODE_PREVIEW_LINES);
              lines.push(...shown);
              if (shown.length < script.length) {
                const hidden = theme.fg("muted", `     ... ${script.length - shown.length} more lines`);
                lines.push(truncateToWidth(hidden + renderExpandHint(theme), width));
              }
              lines.push("");
            }
            const group = codemodeGroups.find((members) => members.some((row) => row.call.id === context.toolCallId));
            if (group !== undefined && group[0]?.call.id !== context.toolCallId) {
              return lines;
            }
            return [theme.fg("dim", HORIZONTAL_RULE.repeat(width)), ...lines];
          },
        };
      },
      renderResult(result, options, theme, context) {
        const parent = getCodemodeRow(context.toolCallId);
        const details = result.details as CodemodeToolDetails | undefined;
        const stockContext = { ...context, lastComponent: undefined };
        let json: string | undefined;
        if (!options.isPartial && !context.isError && result.content.length === 2) {
          try {
            const { text } = result.content[1] as TextContent;
            const blocks = text.split(/(?=^==> text \d+\/\d+ <==\n)/m);
            json = blocks.map((block) => {
              const marker = block.match(/^==> text (\d+)\/\d+ <==\n/);
              let formatted = block.slice(marker?.[0].length ?? 0).trimEnd();
              try {
                formatted = highlightCode(JSON.stringify(JSON.parse(formatted), null, 2), "json").join("\n");
              } catch {}
              const prefix = marker ? `${marker[1]} \u203a ` : blocks.length === 1 ? "1 \u203a " : "";
              return prefix + formatted.replace(/\n/g, `\n${" ".repeat(prefix.length)}`);
            }).join("\n\n");
          } catch {
            // Leave mixed or invalid JSON output to the stock renderer.
          }
        }

        const rows: Component[] = (details?.calls ?? []).map((summary) => {
          const row = parent?.children.find(({ call }) => call.id === summary.id)?.row;
          if (row === undefined) {
            return renderCodemodeSummary(summary, theme, options.expanded);
          }
          row.expanded = options.expanded;
          return row;
        });
        if (options.isPartial && parent !== undefined && details?.calls !== undefined) {
          for (const { call, row } of parent.children) {
            if (row !== undefined && !details.calls.some(({ id }) => id === call.id)) {
              row.expanded = options.expanded;
              rows.push(row);
            }
          }
        }
        const stockResult = details === undefined ? result : { ...result, details: { ...details, calls: [] } };
        if (rows.length === 0 && json === undefined) {
          return stockRenderResult(stockResult, options, theme, stockContext);
        }

        const component = new Container();
        const shown = options.expanded ? rows : rows.slice(-CODEMODE_PREVIEW_CALLS);
        if (shown.length < rows.length) {
          const hidden = theme.fg("muted", `    ... ${rows.length - shown.length} earlier calls`);
          component.addChild(new Text(hidden + renderExpandHint(theme), 0, 0));
        }
        for (const row of shown) {
          component.addChild({
            invalidate() {
              row.invalidate();
            },
            render(width: number) {
              if (width <= 2) {
                return row.render(width);
              }
              return row.render(width - 2).map((line) => `  ${line}`);
            },
          });
        }
        if (json === undefined) {
          component.addChild(stockRenderResult(stockResult, options, theme, stockContext));
        } else {
          component.addChild(stockRenderResult({ ...stockResult, content: [] }, options, theme, {
            ...stockContext,
            durationMs: undefined,
          }));
          const formatted = json;
          let cachedOutputPreview = parent?.cachedOutputPreview;
          component.addChild({
            invalidate() {},
            render(width: number) {
              const lines = [""];
              if (width <= 5) {
                return lines;
              }
              if (cachedOutputPreview?.source !== formatted || cachedOutputPreview.width !== width || cachedOutputPreview.theme !== theme) {
                cachedOutputPreview = {
                  source: formatted,
                  width,
                  theme,
                  lines: new Text(formatted, 0, 0).render(width - 5).map((line) => `     ${line}`),
                };
                if (parent !== undefined) {
                  parent.cachedOutputPreview = cachedOutputPreview;
                }
              }
              const output = cachedOutputPreview.lines;
              const visible = options.expanded ? output : output.slice(0, CODEMODE_OUTPUT_PREVIEW_LINES);
              lines.push(...visible);
              if (visible.length < output.length) {
                const hidden = theme.fg("muted", `     ... ${output.length - visible.length} more lines`);
                lines.push(truncateToWidth(hidden + renderExpandHint(theme), width));
              }
              return lines;
            },
          });
          component.addChild(stockRenderResult({ ...result, content: [], details: undefined }, options, theme, stockContext));
        }
        return component;
      },
    };
  });
}
