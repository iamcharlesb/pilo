import { BaseTool, type BaseToolConfig } from "./base";
import type { ToolResult } from "../schema/types";

export interface BrowserToolConfig extends BaseToolConfig {
  timeout?: number;
  maxContentLength?: number;
  userAgent?: string;
}

/**
 * BrowserTool — fetches a single URL via Node's built-in fetch and strips HTML down to
 * plain text. Static/server-rendered pages only: no JS execution, no clicking or typing,
 * no multi-step sessions, no screenshots. For driving a real browser through a multi-step
 * task (clicking, typing, visual verification), see python/browser_agent instead, which
 * wraps Playwright for exactly that.
 *
 * @example
 * const browser = new BrowserTool()
 * const result = await browser.run("https://www.example.com")
 * // Returns the text content of the page
 */
export class BrowserTool extends BaseTool {
  name = "browser";
  description =
    "Navigate to a URL and fetch its text content. " +
    "Input should be a valid URL (starting with http:// or https://). " +
    "Returns the page's text content, stripped of HTML tags.";

  private timeout: number;
  private maxContentLength: number;
  private userAgent: string;

  constructor(config: BrowserToolConfig = {}) {
    super(config);
    this.timeout = config.timeout ?? 30_000;
    this.maxContentLength = config.maxContentLength ?? 10_000;
    this.userAgent = config.userAgent ?? "Fireworks++/0.1.0 (browser-tool)";
  }

  /** Strip HTML tags and normalize whitespace */
  private extractText(html: string): string {
    return html
      .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, " ")
      .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  /** Check if input is a valid public HTTP(S) URL (blocks SSRF to loopback/private/metadata targets) */
  private isValidUrl(input: string): boolean {
    try {
      const url = new URL(input);
      if (url.protocol !== "http:" && url.protocol !== "https:") return false;
      const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      if (
        !host ||
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host.endsWith(".local") ||
        host.endsWith(".internal") ||
        host === "::1" ||
        host === "0.0.0.0" ||
        host.startsWith("fc") ||
        host.startsWith("fd") ||
        host.startsWith("fe80:")
      ) {
        return false;
      }
      const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
      if (ipv4) {
        const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
        if (
          a === 0 ||
          a === 10 ||
          a === 127 ||
          (a === 169 && b === 254) ||
          (a === 172 && b >= 16 && b <= 31) ||
          (a === 192 && b === 168) ||
          (a === 100 && b >= 64 && b <= 127)
        ) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  private async readBoundedText(response: Response, maxBytes: number): Promise<string> {
    if (!response.body) {
      const text = await response.text();
      return text.slice(0, maxBytes);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    let out = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        out += decoder.decode(value, { stream: true });
        if (total >= maxBytes) {
          await reader.cancel();
          break;
        }
      }
      out += decoder.decode();
    } finally {
      reader.releaseLock();
    }
    return out;
  }

  async call(input: string): Promise<ToolResult> {
    const url = input.trim();

    if (!this.isValidUrl(url)) {
      return {
        output: `Invalid or disallowed URL: "${url}". Please provide a public URL starting with http:// or https://`,
        error: "Invalid URL"
      };
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": this.userAgent,
          "Accept": "text/html,application/xhtml+xml,text/plain",
          "Accept-Language": "en-US,en;q=0.9"
        },
        redirect: "manual",
        signal: controller.signal
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) {
          return { output: `Redirect from ${url} had no Location header`, error: `HTTP ${response.status}` };
        }
        const nextUrl = new URL(location, url).toString();
        if (!this.isValidUrl(nextUrl)) {
          return { output: `Blocked redirect to disallowed URL: "${nextUrl}"`, error: "Disallowed redirect" };
        }
        return { output: `Redirected to ${nextUrl}`, error: `HTTP ${response.status}` };
      }

      if (!response.ok) {
        return {
          output: `Failed to fetch ${url}: HTTP ${response.status} ${response.statusText}`,
          error: `HTTP ${response.status}`
        };
      }

      const contentType = response.headers.get("content-type") ?? "";
      const maxReadBytes = Math.max(this.maxContentLength * 4, 512 * 1024);
      let content: string;

      if (contentType.includes("text/html") || contentType.includes("application/xhtml")) {
        const html = await this.readBoundedText(response, maxReadBytes);
        content = this.extractText(html);
      } else if (contentType.includes("text/")) {
        content = await this.readBoundedText(response, maxReadBytes);
      } else if (contentType.includes("application/json")) {
        const rawJson = await this.readBoundedText(response, maxReadBytes);
        const json = JSON.parse(rawJson);
        content = JSON.stringify(json, null, 2);
      } else {
        return {
          output: `Cannot read content type: ${contentType}`,
          error: "Unsupported content type"
        };
      }

      // Truncate if too long
      if (content.length > this.maxContentLength) {
        content =
          content.slice(0, this.maxContentLength) +
          `\n\n[Content truncated — showing first ${this.maxContentLength} characters of ${content.length} total]`;
      }

      return {
        output: `Content from ${url}:\n\n${content}`,
        metadata: {
          url,
          status: response.status,
          contentType
        }
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("abort")) {
        return {
          output: `Request timed out after ${this.timeout}ms for: ${url}`,
          error: "Timeout"
        };
      }
      return {
        output: `Failed to fetch ${url}: ${message}`,
        error: message
      };
    } finally {
      clearTimeout(timeoutId);
    }
  }
}
