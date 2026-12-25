import {describe, expect, it} from "vitest";
import {
  extractPlainTextFromGmailPayload,
  findPdfAttachmentInGmailPayload,
  MAX_GMAIL_RESEARCH_EMAILS,
  MAX_GMAIL_RESEARCH_JOBS_PER_MONTH,
  MAX_PDF_BYTES,
  MAX_PDF_EXTRACTIONS,
  stripHtmlToText,
} from "../handlers/gmailResearch.js";

describe("gmailResearch helpers", () => {
  it("enforces agreed job, PDF, and monthly quota caps", () => {
    expect(MAX_GMAIL_RESEARCH_EMAILS).toBe(2000);
    expect(MAX_GMAIL_RESEARCH_JOBS_PER_MONTH).toBe(10);
    expect(MAX_PDF_EXTRACTIONS).toBe(30);
    expect(MAX_PDF_BYTES).toBe(2 * 1024 * 1024);
  });

  it("strips scripts, styles, and HTML tags safely to plain text", () => {
    const html =
      "<style>body{color:red}</style><script>alert(1)</script>" +
      "<div>Your&nbsp;invoice total is &lt;₪244.80&gt; &amp; paid</div>";
    expect(stripHtmlToText(html)).toBe(
      "Your invoice total is <₪244.80> & paid"
    );
  });

  it("extracts plain text preferring text/plain over text/html", () => {
    const plainB64 = Buffer.from("Total: 199 ILS", "utf8")
      .toString("base64url");
    const htmlB64 = Buffer.from("<b>Ignored HTML</b>", "utf8")
      .toString("base64url");
    const text = extractPlainTextFromGmailPayload({
      mimeType: "multipart/alternative",
      parts: [
        {mimeType: "text/html", body: {data: htmlB64}},
        {mimeType: "text/plain", body: {data: plainB64}},
      ],
    });
    expect(text).toBe("Total: 199 ILS");
  });

  it("finds PDF attachments under 2 MB and skips oversized ones", () => {
    const found = findPdfAttachmentInGmailPayload({
      mimeType: "multipart/mixed",
      parts: [
        {
          mimeType: "application/pdf",
          filename: "big.pdf",
          body: {attachmentId: "a-big", size: MAX_PDF_BYTES + 1},
        },
        {
          mimeType: "application/pdf",
          filename: "bezeq_2026.pdf",
          body: {attachmentId: "a-ok", size: 120_000},
        },
      ],
    });
    expect(found).toEqual({
      attachmentId: "a-ok",
      filename: "bezeq_2026.pdf",
      size: 120_000,
    });
  });
});
