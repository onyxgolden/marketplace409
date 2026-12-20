import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  PropertyRuleWriteAcknowledgedError,
  PropertyRuleWriteRejectedError,
  SupabasePropertyRuleRepository,
  propertyRuleWriteOutcomeOf,
} from "../supabase-property-rule.repository";

const query = {
  upsert:
    vi.fn(),
  select:
    vi.fn(),
  single:
    vi.fn(),
  eq:
    vi.fn(),
  order:
    vi.fn(),
  is:
    vi.fn(),
  or:
    vi.fn(),
};

const supabaseClient = {
  from:
    vi.fn(() => query),
};

describe(
  "SupabasePropertyRuleRepository",
  () => {
    beforeEach(() => {
      vi.clearAllMocks();

      query.upsert
        .mockReturnValue(query);

      query.select
        .mockReturnValue(query);

      query.eq
        .mockReturnValue(query);

      query.order
        .mockReturnValue(query);

      query.is
        .mockReturnValue(query);

      query.or
        .mockReturnValue(query);
    });

    it(
      "requires an injected Supabase client",
      () => {
        expect(
          () =>
            new SupabasePropertyRuleRepository(
              undefined as never,
            ),
        ).toThrow(
          "SupabasePropertyRuleRepository requires a Supabase client.",
        );
      },
    );

    it(
      "saves through the injected Supabase client",
      async () => {
        query.single.mockResolvedValue({
          data: {
            id:
              "rule-1",
            type:
              "manual",
            property_id:
              "property-1",
            property_snapshot: {
              id:
                "property-1",
              name:
                "Rental 1",
            },
            priority:
              1000,
            owner_id:
              "owner-1",
            organization_id:
              null,
            enabled:
              true,
            match_field:
              "merchantName",
            match_value:
              "LOWES",
            match_mode:
              "equals",
          },
          error:
            null,
          status: 201,
          statusText: "Created",
        });

        const repository =
          new SupabasePropertyRuleRepository(
            supabaseClient,
          );

        const result =
          await repository.save({
            id:
              "rule-1",
            type:
              "manual",
            property: {
              id:
                "property-1",
              name:
                "Rental 1",
            },
            priority:
              1000,
            ownerId:
              "owner-1",
            organizationId:
              null,
            enabled:
              true,
            match: {
              field:
                "merchantName",
              value:
                "LOWES",
              mode:
                "equals",
            },
          });

        expect(
          supabaseClient.from,
        ).toHaveBeenCalledWith(
          "property_rules",
        );

        expect(
          query.upsert,
        ).toHaveBeenCalledWith({
          id:
            "rule-1",
          type:
            "manual",
          property_id:
            "property-1",
          property_snapshot: {
            id:
              "property-1",
            name:
              "Rental 1",
          },
          priority:
            1000,
          owner_id:
            "owner-1",
          organization_id:
            null,
          enabled:
            true,
          match_field:
            "merchantName",
          match_value:
            "LOWES",
          match_mode:
            "equals",
        });

        expect(
          result.property.id,
        ).toBe(
          "property-1",
        );

        expect(
          result.match.value,
        ).toBe(
          "LOWES",
        );
      },
    );


    it(
      "classifies a database error response as a proven rejection (no write)",
      async () => {
        const databaseError = {
          message:
            'new row violates row-level security policy for table "property_rules"',
          code: "42501",
        };
        query.single.mockResolvedValue({
          data: null,
          error: databaseError,
          status: 403,
          statusText: "Forbidden",
        });

        const repository =
          new SupabasePropertyRuleRepository(
            supabaseClient,
          );

        const failure = await repository
          .save({
            id: "rule-1",
            type: "manual",
            property: { id: "property-1" },
            priority: 1000,
            ownerId: "owner-1",
            organizationId: null,
            enabled: true,
            match: {
              field: "merchantName",
              value: "LOWES",
              mode: "equals",
            },
          })
          .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(
          PropertyRuleWriteRejectedError,
        );
        expect(propertyRuleWriteOutcomeOf(failure)).toBe(
          "rejected",
        );
        expect(
          (failure as PropertyRuleWriteRejectedError)
            .databaseError,
        ).toBe(databaseError);
      },
    );

    // FR2 (P1-A residual): the installed postgrest-js builder resolves
    // an error object with status 0 / empty code when fetch fails on
    // the non-idempotent upsert. That shape is NOT positive evidence
    // of rollback — the write may have committed with the
    // acknowledgement lost — so it must never classify rejected.
    it.each([
      [
        "resolved status-0 transport failure (empty code)",
        {
          data: null,
          error: {
            message: "TypeError: fetch failed",
            details: "",
            hint: "",
            code: "",
          },
          status: 0,
          statusText: "",
        },
      ],
      [
        "ambiguous gateway response (502, no database code)",
        {
          data: null,
          error: { message: "Bad Gateway" },
          status: 502,
          statusText: "Bad Gateway",
        },
      ],
      [
        "PostgREST singular-response error (PGRST116 is not rollback proof for a returning write)",
        {
          data: null,
          error: {
            message:
              "JSON object requested, multiple (or no) rows returned",
            details: "Results contain 0 rows",
            hint: null,
            code: "PGRST116",
          },
          status: 406,
          statusText: "Not Acceptable",
        },
      ],
      [
        "statement_completion_unknown (SQLSTATE 40003)",
        {
          data: null,
          error: {
            message: "statement completion unknown",
            details: null,
            hint: null,
            code: "40003",
          },
          status: 500,
          statusText: "Internal Server Error",
        },
      ],
      [
        "connection-class SQLSTATE (08006 connection_failure)",
        {
          data: null,
          error: {
            message: "connection failure",
            details: null,
            hint: null,
            code: "08006",
          },
          status: 500,
          statusText: "Internal Server Error",
        },
      ],
      [
        "undecodable success body (201 with a non-database error)",
        {
          data: null,
          error: { message: "not-json" },
          status: 201,
          statusText: "Created",
        },
      ],
      [
        "database-shaped error without a real HTTP status",
        {
          data: null,
          error: {
            message:
              'new row violates row-level security policy for table "property_rules"',
            code: "42501",
          },
          status: 0,
          statusText: "",
        },
      ],
    ])(
      "classifies %s as unproven (never a rejection)",
      async (_label, response) => {
        query.single.mockResolvedValue(response);

        const repository =
          new SupabasePropertyRuleRepository(
            supabaseClient,
          );

        const failure = await repository
          .save({
            id: "rule-1",
            type: "manual",
            property: { id: "property-1" },
            priority: 1000,
            ownerId: "owner-1",
            organizationId: null,
            enabled: true,
            match: {
              field: "merchantName",
              value: "LOWES",
              mode: "equals",
            },
          })
          .catch((error: unknown) => error);

        expect(failure).not.toBeInstanceOf(
          PropertyRuleWriteRejectedError,
        );
        expect(failure).not.toBeInstanceOf(
          PropertyRuleWriteAcknowledgedError,
        );
        expect(
          propertyRuleWriteOutcomeOf(failure),
        ).toBeUndefined();
      },
    );

    it(
      "classifies a constraint violation (409 + SQLSTATE 23505) as a proven rejection",
      async () => {
        const databaseError = {
          message:
            'duplicate key value violates unique constraint "property_rules_pkey"',
          details: "Key (id)=(rule-1) already exists.",
          hint: null,
          code: "23505",
        };
        query.single.mockResolvedValue({
          data: null,
          error: databaseError,
          status: 409,
          statusText: "Conflict",
        });

        const repository =
          new SupabasePropertyRuleRepository(
            supabaseClient,
          );

        const failure = await repository
          .save({
            id: "rule-1",
            type: "manual",
            property: { id: "property-1" },
            priority: 1000,
            ownerId: "owner-1",
            organizationId: null,
            enabled: true,
            match: {
              field: "merchantName",
              value: "LOWES",
              mode: "equals",
            },
          })
          .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(
          PropertyRuleWriteRejectedError,
        );
        expect(propertyRuleWriteOutcomeOf(failure)).toBe(
          "rejected",
        );
      },
    );

    it(
      "classifies a success status with no acknowledged row as unproven (invalid response, not committed)",
      async () => {
        query.single.mockResolvedValue({
          data: null,
          error: null,
          status: 201,
          statusText: "Created",
        });

        const repository =
          new SupabasePropertyRuleRepository(
            supabaseClient,
          );

        const failure = await repository
          .save({
            id: "rule-1",
            type: "manual",
            property: { id: "property-1" },
            priority: 1000,
            ownerId: "owner-1",
            organizationId: null,
            enabled: true,
            match: {
              field: "merchantName",
              value: "LOWES",
              mode: "equals",
            },
          })
          .catch((error: unknown) => error);

        expect(failure).not.toBeInstanceOf(
          PropertyRuleWriteAcknowledgedError,
        );
        expect(
          propertyRuleWriteOutcomeOf(failure),
        ).toBeUndefined();
      },
    );

    it(
      "saveMany applies the same status-aware classification (status 0 unproven, DB error rejected)",
      async () => {
        const rule = {
          id: "rule-1",
          type: "manual" as const,
          property: { id: "property-1" },
          priority: 1000,
          ownerId: "owner-1",
          organizationId: null,
          enabled: true,
          match: {
            field: "merchantName",
            value: "LOWES",
            mode: "equals" as const,
          },
        };
        const repository =
          new SupabasePropertyRuleRepository(
            supabaseClient,
          );

        query.select.mockReturnValueOnce(
          Promise.resolve({
            data: null,
            error: {
              message: "TypeError: fetch failed",
              details: "",
              hint: "",
              code: "",
            },
            status: 0,
            statusText: "",
          }),
        );
        const unknownFailure = await repository
          .saveMany([rule])
          .catch((error: unknown) => error);
        expect(unknownFailure).not.toBeInstanceOf(
          PropertyRuleWriteRejectedError,
        );
        expect(
          propertyRuleWriteOutcomeOf(unknownFailure),
        ).toBeUndefined();

        query.select.mockReturnValueOnce(
          Promise.resolve({
            data: null,
            error: {
              message:
                'new row violates row-level security policy for table "property_rules"',
              code: "42501",
            },
            status: 403,
            statusText: "Forbidden",
          }),
        );
        const rejectedFailure = await repository
          .saveMany([rule])
          .catch((error: unknown) => error);
        expect(rejectedFailure).toBeInstanceOf(
          PropertyRuleWriteRejectedError,
        );
        expect(
          propertyRuleWriteOutcomeOf(rejectedFailure),
        ).toBe("rejected");
      },
    );

    it(
      "classifies a thrown transport error as unproven (never a rejection)",
      async () => {
        const transportError = new TypeError(
          "fetch failed: response lost after dispatch",
        );
        query.single.mockRejectedValue(transportError);

        const repository =
          new SupabasePropertyRuleRepository(
            supabaseClient,
          );

        const failure = await repository
          .save({
            id: "rule-1",
            type: "manual",
            property: { id: "property-1" },
            priority: 1000,
            ownerId: "owner-1",
            organizationId: null,
            enabled: true,
            match: {
              field: "merchantName",
              value: "LOWES",
              mode: "equals",
            },
          })
          .catch((error: unknown) => error);

        expect(failure).toBe(transportError);
        expect(
          propertyRuleWriteOutcomeOf(failure),
        ).toBeUndefined();
      },
    );

    it(
      "classifies a row-conversion fault after acknowledgement as committed, carrying the acknowledged rule",
      async () => {
        query.single.mockResolvedValue({
          data: {
            id: "rule-1",
            type: "manual",
            property_id: "property-1",
            // Undecodable snapshot: conversion must fail AFTER the
            // write was acknowledged.
            property_snapshot: null,
            priority: 1000,
            owner_id: "owner-1",
            organization_id: null,
            enabled: true,
            match_field: "merchantName",
            match_value: "LOWES",
            match_mode: "equals",
          },
          error: null,
          status: 201,
          statusText: "Created",
        });

        const repository =
          new SupabasePropertyRuleRepository(
            supabaseClient,
          );

        const failure = await repository
          .save({
            id: "rule-1",
            type: "manual",
            property: {
              id: "property-1",
              name: "Rental 1",
            },
            priority: 1000,
            ownerId: "owner-1",
            organizationId: null,
            enabled: true,
            match: {
              field: "merchantName",
              value: "LOWES",
              mode: "equals",
            },
          })
          .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(
          PropertyRuleWriteAcknowledgedError,
        );
        expect(propertyRuleWriteOutcomeOf(failure)).toBe(
          "acknowledged",
        );
        expect(
          (failure as PropertyRuleWriteAcknowledgedError)
            .acknowledgedRule,
        ).toEqual({
          id: "rule-1",
          type: "manual",
          property: {
            id: "property-1",
            name: "Rental 1",
          },
          priority: 1000,
          ownerId: "owner-1",
          organizationId: null,
          enabled: true,
          match: {
            field: "merchantName",
            value: "LOWES",
            mode: "equals",
          },
        });
      },
    );

    it(
      "finds enabled owner-scoped rules ordered by priority",
      async () => {
        query.or.mockImplementation(() => ({
          ...query,
          is:
            vi.fn().mockResolvedValue({
              data: [
                {
                  id:
                    "rule-1",
                  type:
                    "manual",
                  property_id:
                    "property-1",
                  property_snapshot: {
                    id:
                      "property-1",
                    name:
                      "Rental 1",
                  },
                  priority:
                    1000,
                  owner_id:
                    "owner-1",
                  organization_id:
                    null,
                  enabled:
                    true,
                  match_field:
                    "merchantName",
                  match_value:
                    "LOWES",
                  match_mode:
                    "equals",
                },
              ],
              error:
                null,
            }),
        }));

        const repository =
          new SupabasePropertyRuleRepository(
            supabaseClient,
          );

        const result =
          await repository.findRules({
            ownerId:
              "owner-1",
            organizationId:
              null,
          });

        expect(
          query.eq,
        ).toHaveBeenCalledWith(
          "enabled",
          true,
        );

        expect(
          query.order,
        ).toHaveBeenCalledWith(
          "priority",
          {
            ascending:
              false,
          },
        );

        expect(
          query.or,
        ).toHaveBeenCalledWith(
          "owner_id.is.null,owner_id.eq.owner-1",
        );

        expect(result).toHaveLength(1);

        expect(
          result[0].id,
        ).toBe(
          "rule-1",
        );
      },
    );

    it(
      "uses global-only filters when no owner or organization exists",
      async () => {
        query.is
          .mockReturnValueOnce(query)
          .mockResolvedValueOnce({
            data: [],
            error: null,
          });

        const repository =
          new SupabasePropertyRuleRepository(
            supabaseClient,
          );

        await repository.findRules();

        expect(
          query.is,
        ).toHaveBeenNthCalledWith(
          1,
          "owner_id",
          null,
        );

        expect(
          query.is,
        ).toHaveBeenNthCalledWith(
          2,
          "organization_id",
          null,
        );
      },
    );
  },
);
