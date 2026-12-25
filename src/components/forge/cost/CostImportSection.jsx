"use client";

// FORGE Cost Tracking -- CSV/Excel import section of /forge/cost.
// Flow: pick a .csv/.xlsx billing file -> columns are matched (saved
// mapping preset per company/source, or by hand) -> preview shows
// every row with its errors and already-imported flags -> confirm
// imports the good rows and skips the rest (all-or-nothing optional).
// Nothing writes on preview. Mappings and import history are
// editable incl. delete; deleting either never deletes transactions.
// One column, 360px-usable, 44px touch targets, plain-words messages.

import { useState } from "react";
import { useStaleWhileRevalidate } from "@/hooks/useStaleWhileRevalidate";
import { IMPORT_FIELDS } from "@/domains/cost-tracking/costImport";
import { money } from "./CostTransactionsSection";

const TOUCH_TARGET_PX = 44;
const inputStyle = { minHeight: TOUCH_TARGET_PX, width: "100%", boxSizing: "border-box" };

async function api(path, options = {}) {
  const response = await fetch(path, { headers: { "Content-Type": "application/json" }, ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Something went wrong. Try again.");
  return body;
}

async function upload(path, file, fields) {
  const form = new FormData();
  form.append("file", file);
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null && value !== undefined && value !== "") form.append(key, value);
  }
  const response = await fetch(path, { method: "POST", body: form });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Something went wrong. Try again.");
  return body;
}

export default function CostImportSection({ projects }) {
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState(null);
  const [headers, setHeaders] = useState([]);
  const [columnMap, setColumnMap] = useState({});
  const [projectId, setProjectId] = useState("");
  const [mappingId, setMappingId] = useState("");
  const [mappingName, setMappingName] = useState("");
  const [companyName, setCompanyName] = useState("");
  const [editingMappingId, setEditingMappingId] = useState(null);
  const [allOrNothing, setAllOrNothing] = useState(false);
  const [preview, setPreview] = useState(null);

  const mappingsQuery = useStaleWhileRevalidate(
    "cost:import-mappings",
    () => api("/api/forge/cost/import-mappings"),
    { ttlMs: 10_000 },
  );
  const batchesQuery = useStaleWhileRevalidate(
    "cost:import-batches",
    () => api("/api/forge/cost/import-batches"),
    { ttlMs: 10_000 },
  );
  const mappings = mappingsQuery.data ? mappingsQuery.data.mappings || [] : null;
  const batches = batchesQuery.data ? batchesQuery.data.batches || [] : null;
  const loadError = mappingsQuery.error ? mappingsQuery.error.message || String(mappingsQuery.error) : null;
  const notApplied = Boolean(loadError && /not been applied/.test(loadError));

  async function run(action) {
    setBusy(true);
    setNotice(null);
    try {
      const message = await action();
      if (message) setNotice(message);
    } catch (error) {
      setNotice(error.message || "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  function pickMapping(id) {
    setMappingId(id);
    setPreview(null);
    const mapping = (mappings || []).find((entry) => entry.id === id);
    if (mapping) {
      setColumnMap(mapping.column_map || {});
      if (mapping.project_id) setProjectId(mapping.project_id);
      setMappingName(mapping.name);
      setCompanyName(mapping.company_name || "");
    }
  }

  async function handleFile(event) {
    const chosen = event.target.files?.[0] || null;
    setFile(chosen);
    setPreview(null);
    if (!chosen) return;
    await run(async () => {
      const body = await upload("/api/forge/cost/import/preview", chosen, {});
      setHeaders(body.headers || []);
      if (!mappingId) setColumnMap(body.suggestedColumnMap || {});
      return body.message;
    });
  }

  const importFields = () => ({
    columnMap: JSON.stringify(columnMap),
    projectId,
    mappingId: mappingId || null,
    allOrNothing: allOrNothing ? "true" : null,
  });

  async function handlePreview() {
    if (!file) { setNotice("Choose a .csv or .xlsx file first."); return; }
    await run(async () => {
      const body = await upload("/api/forge/cost/import/preview", file, importFields());
      setPreview(body);
      return body.message;
    });
  }

  async function handleConfirm() {
    if (!file) { setNotice("Choose a .csv or .xlsx file first."); return; }
    await run(async () => {
      const body = await upload("/api/forge/cost/import", file, importFields());
      setPreview(null);
      await batchesQuery.refresh();
      return body.message;
    });
  }

  async function handleSaveMapping() {
    await run(async () => {
      const payload = {
        name: mappingName, companyName, projectId: projectId || null, columnMap,
      };
      const body = editingMappingId
        ? await api(`/api/forge/cost/import-mappings/${editingMappingId}`, {
          method: "PATCH", body: JSON.stringify(payload),
        })
        : await api("/api/forge/cost/import-mappings", {
          method: "POST", body: JSON.stringify(payload),
        });
      setEditingMappingId(null);
      if (body.mappingId) setMappingId(body.mappingId);
      await mappingsQuery.refresh();
      return body.message;
    });
  }

  function startEditMapping(mapping) {
    setEditingMappingId(mapping.id);
    setMappingId(mapping.id);
    setMappingName(mapping.name);
    setCompanyName(mapping.company_name || "");
    setColumnMap(mapping.column_map || {});
    if (mapping.project_id) setProjectId(mapping.project_id);
    setNotice(`Editing saved mapping "${mapping.name}" — change the columns, then Save mapping.`);
  }

  async function handleDeleteMapping(mapping) {
    await run(async () => {
      const body = await api(`/api/forge/cost/import-mappings/${mapping.id}`, { method: "DELETE" });
      if (mappingId === mapping.id) setMappingId("");
      if (editingMappingId === mapping.id) setEditingMappingId(null);
      await mappingsQuery.refresh();
      return body.message;
    });
  }

  async function handleDeleteBatch(batch) {
    await run(async () => {
      const body = await api(`/api/forge/cost/import-batches/${batch.id}`, { method: "DELETE" });
      await batchesQuery.refresh();
      return body.message;
    });
  }

  return (
    <section aria-label="Import cost transactions">
      <h2>Import transactions (CSV / Excel)</h2>
      {notApplied && (
        <p>Import is not available yet — the database change for this feature has not been applied.</p>
      )}
      {notice && <p role="status">{notice}</p>}

      <label>
        Billing file (.csv or .xlsx)
        <input
          type="file"
          accept=".csv,.xlsx,.tsv,.txt"
          onChange={handleFile}
          style={inputStyle}
        />
      </label>
      <label>
        Saved mapping
        <select
          value={mappingId}
          onChange={(event) => pickMapping(event.target.value)}
          style={inputStyle}
        >
          <option value="">Match columns by hand</option>
          {(mappings || []).map((mapping) => (
            <option key={mapping.id} value={mapping.id}>
              {mapping.name}{mapping.company_name ? ` (${mapping.company_name})` : ""}
            </option>
          ))}
        </select>
      </label>
      <label>
        Project
        <select
          value={projectId}
          onChange={(event) => { setProjectId(event.target.value); setPreview(null); }}
          style={inputStyle}
        >
          <option value="">Pick a project (or map a Project column)</option>
          {(projects || []).map((project) => (
            <option key={project.id} value={project.id}>{project.label}</option>
          ))}
        </select>
      </label>

      {headers.length > 0 && (
        <fieldset>
          <legend>Match file columns to cost fields</legend>
          {IMPORT_FIELDS.map((field) => (
            <label key={field.key}>
              {field.label}{field.required ? " (required)" : ""}
              <select
                value={columnMap[field.key] || ""}
                onChange={(event) => {
                  setColumnMap({ ...columnMap, [field.key]: event.target.value });
                  setPreview(null);
                }}
                style={inputStyle}
              >
                <option value="">— not in file —</option>
                {headers.map((header) => (
                  <option key={header} value={header}>{header}</option>
                ))}
              </select>
            </label>
          ))}
          <label>
            Mapping name (to reuse next time)
            <input
              value={mappingName}
              onChange={(event) => setMappingName(event.target.value)}
              placeholder="e.g. ETS weekly billing"
              style={inputStyle}
            />
          </label>
          <label>
            Company
            <input
              value={companyName}
              onChange={(event) => setCompanyName(event.target.value)}
              style={inputStyle}
            />
          </label>
          <button type="button" disabled={busy} onClick={handleSaveMapping} style={{ minHeight: TOUCH_TARGET_PX }}>
            {editingMappingId ? "Save mapping changes" : "Save mapping"}
          </button>
        </fieldset>
      )}

      <label>
        <input
          type="checkbox"
          checked={allOrNothing}
          onChange={(event) => setAllOrNothing(event.target.checked)}
        />
        {" "}All-or-nothing (refuse the whole file if any row has an error;
        otherwise good rows import and bad rows skip)
      </label>
      <div>
        <button type="button" disabled={busy || !file} onClick={handlePreview} style={{ minHeight: TOUCH_TARGET_PX }}>
          Preview import
        </button>
        <button
          type="button"
          disabled={busy || !file || !preview || !preview.summary?.importableCount}
          onClick={handleConfirm}
          style={{ minHeight: TOUCH_TARGET_PX }}
        >
          {preview
            ? `Import ${preview.summary.importableCount} rows (${money(preview.summary.importableTotal)})`
            : "Import"}
        </button>
      </div>

      {preview && (
        <div>
          <h3>Preview — {preview.fileName}</h3>
          <p>
            {preview.summary.importableCount} ready, {preview.summary.errorCount} with errors,{" "}
            {preview.summary.duplicateCount} already imported. Nothing is saved until you confirm.
          </p>
          <ul>
            {preview.rows.map((row) => (
              <li key={row.rowNumber}>
                Row {row.rowNumber}: {row.display.txnDate} · {row.display.costCode} ·{" "}
                {row.display.amount === null ? "—" : money(row.display.amount)}
                {row.display.vendor ? ` · ${row.display.vendor}` : ""}
                {row.duplicate && <strong> — already imported, will skip</strong>}
                {row.errors.length > 0 && (
                  <span> — {row.errors.join(" ")}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {mappings && mappings.length > 0 && (
        <div>
          <h3>Saved mappings</h3>
          <ul>
            {mappings.map((mapping) => (
              <li key={mapping.id}>
                {mapping.name}{mapping.company_name ? ` (${mapping.company_name})` : ""}
                {" "}
                <button type="button" disabled={busy} onClick={() => startEditMapping(mapping)} style={{ minHeight: TOUCH_TARGET_PX }}>
                  Edit
                </button>
                <button type="button" disabled={busy} onClick={() => handleDeleteMapping(mapping)} style={{ minHeight: TOUCH_TARGET_PX }}>
                  Delete
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {batches && batches.length > 0 && (
        <div>
          <h3>Import history</h3>
          <ul>
            {batches.map((batch) => (
              <li key={batch.id}>
                {batch.file_name} — imported {batch.imported_count} of {batch.row_count} rows
                ({money(batch.imported_total)})
                {batch.error_count ? `, ${batch.error_count} skipped with errors` : ""}
                {batch.duplicate_count ? `, ${batch.duplicate_count} already imported` : ""}
                {batch.mapping_name ? ` · mapping "${batch.mapping_name}"` : ""}
                {" "}
                <button type="button" disabled={busy} onClick={() => handleDeleteBatch(batch)} style={{ minHeight: TOUCH_TARGET_PX }}>
                  Delete record
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
