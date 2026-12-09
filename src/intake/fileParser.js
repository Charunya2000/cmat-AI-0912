export const clean = (v = "") => String(v).replace(/\s+/g, " ").trim();

export function hasCompoundFileHeader(buffer) {
  const bytes = new Uint8Array(buffer || 0);
  const signature = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  return signature.every((value, index) => bytes[index] === value);
}

export async function parseUploadedFile(file) {
  const name = file?.name || "Uploaded file";
  const ext = name.split(".").pop()?.toLowerCase();
  if (["xlsx", "xls", "xlsm", "csv"].includes(ext)) {
    try {
      const XLSX = await import("xlsx");
      const buffer = await file.arrayBuffer();

      // Modern .xlsx/.xlsm files should be ZIP-based. If they have an OLE/CFB
      // signature instead, they are typically encrypted OOXML or mislabeled
      // legacy workbooks. Skip the browser parser so the backend can decide
      // whether a password is required.
      if (["xlsx", "xlsm"].includes(ext) && hasCompoundFileHeader(buffer)) {
        return {
          name,
          ext,
          sheetNames: [],
          text: `${name}\nLocal parser deferred this spreadsheet to the backend because it uses a compound-file container that may require a password or specialized Office parsing.`,
          sheets: [],
          unsupported: true,
        };
      }

      const workbook = XLSX.read(buffer, { type: "array" });
      const sheets = workbook.SheetNames.map((sheetName) => {
        const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, blankrows: false, defval: "" });
        const text = rows.map((row) => row.map(clean).filter(Boolean).join(" | ")).join("\n");
        return { sheetName, rows, text };
      });
      return { name, ext, sheetNames: workbook.SheetNames, text: sheets.map((s) => `## ${s.sheetName}\n${s.text}`).join("\n\n"), sheets };
    } catch (err) {
      const detail = String(err?.message || err || "Unknown parse error");
      return {
        name,
        ext,
        sheetNames: [],
        text: `${name}\nLocal parser could not open this spreadsheet (${detail}). Use backend extraction for this file.`,
        sheets: [],
        unsupported: true,
      };
    }
  }
  if (["txt", "md"].includes(ext)) return { name, ext, sheetNames: [], text: await file.text(), sheets: [] };
  return { name, ext, sheetNames: [], text: `${name}\nUnsupported local parser type: ${ext}. Use LLM/backend extraction for this file type.`, sheets: [], unsupported: true };
}
export async function parseUploadedFiles(files = []) {
  const parsedFiles = [];
  for (const file of files) {
    try {
      parsedFiles.push(await parseUploadedFile(file));
    } catch (err) {
      const name = file?.name || "Uploaded file";
      const ext = name.split(".").pop()?.toLowerCase() || "unknown";
      const detail = String(err?.message || err || "Unknown parse error");
      parsedFiles.push({
        name,
        ext,
        sheetNames: [],
        text: `${name}\nLocal parser failed (${detail}). Use backend extraction for this file.`,
        sheets: [],
        unsupported: true,
      });
    }
  }
  return { parsedFiles, rawText: parsedFiles.map((f) => `${f.name}\n${f.text}`).join("\n\n"), fileNames: parsedFiles.map((f) => f.name) };
}
