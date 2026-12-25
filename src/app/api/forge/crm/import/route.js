import { NextResponse } from "next/server";
import { createAuthenticatedForgeApplication } from "@/lib/supabase/createAuthenticatedForgeApplication";
import {
  buildCrmImportPreview,
  loadImportContext,
  readCrmImportRequest,
  resolveImportMapping,
} from "../crmImportShared";
import {
  UNIQUE_VIOLATION,
  isMissing,
  notAppliedResponse,
} from "../crmRouteShared";

// FORGE CRM slice 4 -- CSV import confirm. Re-parses and re-validates
// server-side; client rows are never trusted. Partial by default: good
// rows import, error/duplicate rows skip and are counted in the
// confirmation + batch audit record. allOrNothing refuses the whole
// file on any row error (duplicates still skip). Unknown companies and
// tags named in the preview are created here, once, only for rows that
// actually post. Batch row first (FK), then one array insert of records
// (atomic statement; the partial unique fingerprint index is the
// duplicate guarantee -- a race surfaces as a plain-words 409 and the
// batch audit row is cleaned up best-effort, Cost Tracking pattern).

export async function POST(request) {
  try {
    const authenticated = await createAuthenticatedForgeApplication();
    if (authenticated.response) return authenticated.response;
    const ownerId = authenticated.effectiveOwnerId;
    const client = authenticated.supabaseClient;
    const parsed = await readCrmImportRequest(request);
    if (parsed.error) {
      return NextResponse.json({ error: parsed.error }, { status: parsed.status });
    }
    const resolved = await resolveImportMapping(client, ownerId, parsed);
    if (resolved.response) return resolved.response;
    if (!resolved.columnMap) {
      return NextResponse.json(
        { error: "Map the file columns before importing." }, { status: 400 });
    }
    const context = await loadImportContext(client, ownerId, parsed.target);
    if (context.response) return context.response;
    const built = buildCrmImportPreview(
      parsed, resolved.columnMap, resolved.defaults, context);
    if (built.response) return built.response;
    const { preview } = built;
    const { counts } = preview;

    if (parsed.allOrNothing && counts.errors > 0) {
      return NextResponse.json(
        {
          error: `Nothing was imported: ${counts.errors} row${counts.errors === 1 ? "" : "s"} ha${counts.errors === 1 ? "s" : "ve"} errors and all-or-nothing is on. Fix the file or turn it off.`,
          counts,
        },
        { status: 400 },
      );
    }
    const posting = preview.rows.filter((row) => row.value && !row.duplicate);
    if (!posting.length) {
      return NextResponse.json(
        {
          error: counts.duplicates && !counts.errors
            ? "Nothing was imported: every row was already imported before."
            : "Nothing was imported: no row in this file can be imported.",
          counts,
        },
        { status: 400 },
      );
    }

    const now = new Date().toISOString();
    const batch = {
      owner_id: ownerId,
      id: `crm_import_batch_${crypto.randomUUID()}`,
      target: parsed.target,
      file_name: parsed.fileName,
      file_fingerprint: parsed.fileFingerprint,
      mapping_id: resolved.mapping ? resolved.mapping.id : null,
      mapping_name: resolved.mapping ? resolved.mapping.name : null,
      row_count: counts.rowCount,
      imported_count: posting.length,
      error_count: counts.errors,
      duplicate_count: counts.duplicates,
      companies_created: preview.companiesToCreate.length,
      created_at: now,
    };
    const { error: batchError } = await client.from("crm_import_batches").insert(batch);
    if (batchError) {
      if (isMissing(batchError)) return notAppliedResponse();
      throw batchError;
    }
    const cleanupBatch = async () => {
      await client.from("crm_import_batches")
        .delete().eq("owner_id", ownerId).eq("id", batch.id);
    };

    // Companies to create (contact import), once each.
    const companyIdByName = new Map();
    for (const company of context.companies) {
      const key = company.name.trim().toLowerCase();
      if (!companyIdByName.has(key)) companyIdByName.set(key, company.id);
    }
    if (preview.companiesToCreate.length) {
      const newCompanies = preview.companiesToCreate.map((name) => ({
        owner_id: ownerId,
        id: `crm_company_${crypto.randomUUID()}`,
        name,
        kind: resolved.defaults.companyKind || "other",
        created_at: now,
        updated_at: now,
      }));
      const { error } = await client.from("crm_companies").insert(newCompanies);
      if (error) {
        await cleanupBatch();
        if (isMissing(error)) return notAppliedResponse();
        throw error;
      }
      for (const company of newCompanies) {
        companyIdByName.set(company.name.trim().toLowerCase(), company.id);
      }
    }

    // Tags to create, once each; existing tags resolve by name.
    const tagIdByName = new Map(
      context.existingTags.map((tag) => [tag.name.trim().toLowerCase(), tag.id]));
    if (preview.tagsToCreate.length) {
      const newTags = preview.tagsToCreate.map((name) => ({
        owner_id: ownerId,
        id: `crm_tag_${crypto.randomUUID()}`,
        name,
        color: null,
        created_at: now,
        updated_at: now,
      }));
      const { error } = await client.from("crm_tags").insert(newTags);
      if (error) {
        await cleanupBatch();
        if (error.code === UNIQUE_VIOLATION) {
          return NextResponse.json(
            { error: "A tag in this file was just created elsewhere. Preview again and re-import." },
            { status: 409 },
          );
        }
        if (isMissing(error)) return notAppliedResponse();
        throw error;
      }
      for (const tag of newTags) {
        tagIdByName.set(tag.name.trim().toLowerCase(), tag.id);
      }
    }

    const table = parsed.target === "contacts" ? "crm_contacts" : "crm_companies";
    const idPrefix = parsed.target === "contacts" ? "crm_contact_" : "crm_company_";
    const records = posting.map((row) => {
      const record = {
        owner_id: ownerId,
        id: `${idPrefix}${crypto.randomUUID()}`,
        ...row.value,
        import_batch_id: batch.id,
        import_row_fingerprint: row.fingerprint,
        created_at: now,
        updated_at: now,
      };
      if (parsed.target === "contacts") {
        record.company_id = row.companyName
          ? companyIdByName.get(row.companyName.trim().toLowerCase()) || null
          : null;
      }
      return record;
    });
    const { error: insertError } = await client.from(table).insert(records);
    if (insertError) {
      await cleanupBatch();
      if (insertError.code === UNIQUE_VIOLATION) {
        return NextResponse.json(
          { error: "Some rows were just imported elsewhere. Preview again — already-imported rows will skip." },
          { status: 409 },
        );
      }
      if (isMissing(insertError)) return notAppliedResponse();
      throw insertError;
    }

    const tagLinks = [];
    posting.forEach((row, index) => {
      for (const tagName of row.tagNames) {
        const tagId = tagIdByName.get(tagName.trim().toLowerCase());
        if (!tagId) continue;
        tagLinks.push({
          owner_id: ownerId,
          id: `crm_tag_link_${crypto.randomUUID()}`,
          tag_id: tagId,
          contact_id: parsed.target === "contacts" ? records[index].id : null,
          company_id: parsed.target === "companies" ? records[index].id : null,
          created_at: now,
        });
      }
    });
    if (tagLinks.length) {
      const { error: linkError } = await client.from("crm_tag_links").insert(tagLinks);
      if (linkError) throw linkError;
    }

    const noun = parsed.target === "contacts"
      ? `contact${posting.length === 1 ? "" : "s"}`
      : `compan${posting.length === 1 ? "y" : "ies"}`;
    const parts = [`Imported ${posting.length} ${noun}`];
    if (preview.companiesToCreate.length) {
      parts.push(`created ${preview.companiesToCreate.length} compan${preview.companiesToCreate.length === 1 ? "y" : "ies"}`);
    }
    if (preview.tagsToCreate.length) {
      parts.push(`created ${preview.tagsToCreate.length} tag${preview.tagsToCreate.length === 1 ? "" : "s"}`);
    }
    if (counts.duplicates) {
      parts.push(`skipped ${counts.duplicates} already-imported row${counts.duplicates === 1 ? "" : "s"}`);
    }
    if (counts.errors) {
      parts.push(`skipped ${counts.errors} row${counts.errors === 1 ? "" : "s"} with errors`);
    }
    return NextResponse.json({
      success: true,
      batchId: batch.id,
      counts,
      message: `${parts.join("; ")}.`,
    });
  } catch (error) {
    console.error("CRM import error", error);
    return NextResponse.json({ error: "Unable to import this file." }, { status: 500 });
  }
}
