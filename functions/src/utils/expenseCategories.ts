/**
 * Fixed Hebrew expense categories (קבוצת הוצאות -> סוג ההוצאה)
 * and cell/filename sanitization helpers for receipt capture.
 */

export const EXPENSE_CATEGORIES: Record<string, readonly string[]> = {
  "סחורה": ["קניית סחורה למכירה", "הובלת סחורה", "אחסון סחורה"],
  "ציוד וחומרי גלם": [
    "ציוד מתכלה",
    "כלי עבודה - שוטף",
    "חומרי עבודה - שוטף",
    "מכונות - רכוש קבוע",
  ],
  "ספקים / נותני שירות": [
    "נותני שירות / אאוטסורסינג",
    "מתן יעוץ / טיפול",
    "הדרכות מקצועיות",
    "אמנים",
    "אולפנים וחדרי עבודה",
    "יעוץ אומנותי",
    "ספקים / נותני שירות-אחר",
  ],
  "דיור": [],
  "הנהלה וכלליות": [
    "צרכי משרד",
    "ריהוט - רכוש קבוע",
    "אחזקה",
    "כיבוד",
    "כללי הנהלה",
    "שכירות משרד",
  ],
  "תקשורת": [
    "טלפון",
    "סלולארי",
    "אינטרנט",
    "אינטרנט מוכר מלא (מהבית)",
    "קניית מכשיר סלולארי",
  ],
  "מחשוב": [
    "מחשוב - רכוש קבוע",
    "תוכנות",
    "שירותי מחשוב",
    "ביטוח מחשובי",
    "אתר אינטרנט",
  ],
  "רכב ותחבורה": [
    "תיקונים וכללי",
    "דלק",
    "ביטוח רכב",
    "רישיון רכב",
    "כבישי אגרה",
    "השכרת רכב",
  ],
  "בנקים, ביטוחים ועמלות": [],
  "מידע, השתלמויות וייעוץ": [],
  "חשבונאות ומשפטיות": [
    "הנהלת חשבונות",
    "ייעוץ מס",
    "הוצאות משפטיות",
    "אגרת חברות",
  ],
  "שיווק, פרסום וקידום מכירות": [],
  "שונות": [
    "קבלני משנה",
    "ביגוד מקצועי",
    "מתנות לחג ללקוחות וספקים",
    "נסיעות לחו\"ל",
    "שונות-אחר",
    "אגרה כללית",
    "שונות - רכוש קבוע",
    "שכר",
    "תרומות",
  ],
  "תפעוליות": ["אירועים"],
};

export const EXPENSE_GROUPS = Object.keys(EXPENSE_CATEGORIES);

/**
 * Checks whether an expense group and type exist in the fixed mapping.
 * @param {string} group Expense group (קבוצת הוצאות).
 * @param {string} type Expense type (סוג ההוצאה).
 * @return {object} Existence flags.
 */
export function checkExpenseCategoryExists(
  group: string,
  type: string
): {groupExists: boolean; typeExists: boolean} {
  const trimmedGroup = group.trim();
  const trimmedType = type.trim();
  const types = EXPENSE_CATEGORIES[trimmedGroup];
  if (!types) {
    return {groupExists: false, typeExists: false};
  }
  if (!trimmedType) {
    return {groupExists: true, typeExists: types.length === 0};
  }
  return {
    groupExists: true,
    typeExists: types.includes(trimmedType),
  };
}

/**
 * Formats the fixed expense categories as a compact string for the LLM prompt.
 * @return {string} Formatted category mapping.
 */
export function formatExpenseCategoriesForPrompt(): string {
  return Object.entries(EXPENSE_CATEGORIES)
    .map(([group, types]) =>
      types.length > 0 ?
        `${group}: ${types.join(", ")}` :
        `${group}: (ללא תת-סוגים מוגדרים)`
    )
    .join("\n");
}

/**
 * Prevents Google Sheets formula injection by prefixing leading formula
 * characters (=, +, -, @, tab, CR) with a single quote.
 * @param {string} value Raw cell string.
 * @return {string} Safe cell string.
 */
export function sanitizeSheetCellValue(value: string): string {
  const cleaned = value.replace(/[\r\n\t]+/g, " ").trim();
  if (/^[=+\-@]/.test(cleaned)) {
    return `'${cleaned}`;
  }
  return cleaned;
}

/**
 * Sanitizes a filename for Google Drive upload by stripping path separators
 * and control characters.
 * @param {string} fileName Raw filename.
 * @return {string} Sanitized filename.
 */
export function sanitizeDriveFileName(fileName: string): string {
  const noCtrl = Array.from(fileName)
    .map((ch) => (ch.charCodeAt(0) < 32 ? " " : ch))
    .join("");
  const cleaned = noCtrl
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 140) || "receipt";
}

/**
 * Extracts a 4-digit year (e.g. "2026") from an invoice date string, falling
 * back to the current year in Asia/Jerusalem.
 * @param {string} invoiceDate Date string (e.g. "1/1/2026" or "2026-01-01").
 * @param {number} nowMs Current timestamp ms.
 * @return {string} Four-digit year.
 */
export function extractYearFromDate(
  invoiceDate: string,
  nowMs: number
): string {
  const match = invoiceDate.match(/\b(20\d{2})\b/);
  if (match) return match[1];
  const dt = new Date(nowMs);
  return String(dt.getUTCFullYear());
}
