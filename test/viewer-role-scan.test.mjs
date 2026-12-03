// Scan supabase/*.sql files to ensure write policies use is_admin_owner_aal2(), not is_admin_aal2().
// A write policy on orders/meals/ingredient_prices/order_messages that uses is_admin_aal2() gives viewers write access.
// This test fails if admin_roles.sql, admin_mfa.sql, orders_slot_issue.sql or any other loose file
// recreates these write policies with the wrong check.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SUPABASE_DIR = path.join(ROOT, "supabase");

describe("Viewer role security: SQL file scan for insecure write policies", () => {
  const PROTECTED_TABLES = ["orders", "meals", "ingredient_prices", "order_messages"];
  const WRITE_OPERATIONS = ["insert", "update", "delete"];

  // Patterns for security definer functions that write to protected tables and check is_admin_aal2()
  const functionPatterns = [
    {
      name: "admin_mark_received",
      table: "orders",
      pattern: /create\s+(?:or\s+replace\s+)?function\s+public\.admin_mark_received.*security\s+definer.*is_admin_aal2\(\)/is,
    },
  ];

  it("No SQL file recreates write policies on protected tables with is_admin_aal2()", () => {
    const sqlFiles = readdirSync(SUPABASE_DIR).filter(f => f.endsWith(".sql"));
    const violations = [];

    for (const file of sqlFiles) {
      const content = readFileSync(path.join(SUPABASE_DIR, file), "utf8");

      // Find all CREATE POLICY statements for protected tables and write operations
      for (const table of PROTECTED_TABLES) {
        for (const op of WRITE_OPERATIONS) {
          // Match: create policy ... on {table} for {op} ... semicolon
          const policyPattern = new RegExp(
            `create\\s+policy\\s+[^;]+on\\s+public\\.${table}\\s+for\\s+${op}[^;]+;`,
            "gis"
          );
          const policyMatches = content.match(policyPattern) || [];

          for (const policyText of policyMatches) {
            // Check if this policy uses is_admin_aal2() (bad) and not is_admin_owner_aal2() (good)
            const usesAdminAal2 = /(?:using|with\s+check)\s*\([^)]*\bis_admin_aal2\(\)/i.test(policyText);
            const usesOwnerAal2 = /(?:using|with\s+check)\s*\([^)]*\bis_admin_owner_aal2\(\)/i.test(policyText);

            if (usesAdminAal2 && !usesOwnerAal2) {
              violations.push(`${file}: ${table} ${op.toUpperCase()} policy uses is_admin_aal2() instead of is_admin_owner_aal2()`);
            }
          }
        }
      }
    }

    if (violations.length > 0) {
      assert.fail(
        `Found ${violations.length} insecure write policy/policies:\n${violations.join("\n")}\n\n` +
        `Write policies on orders/meals/ingredient_prices/order_messages MUST use is_admin_owner_aal2(), not is_admin_aal2().\n` +
        `Viewers must not be able to write. Update the SQL file(s) to use is_admin_owner_aal2() in USING/WITH CHECK clauses.`
      );
    }
  });

  it("No SQL file recreates security definer write functions with is_admin_aal2()", () => {
    const sqlFiles = readdirSync(SUPABASE_DIR).filter(f => f.endsWith(".sql"));
    const violations = [];

    for (const file of sqlFiles) {
      const content = readFileSync(path.join(SUPABASE_DIR, file), "utf8");

      for (const { name, table, pattern } of functionPatterns) {
        if (pattern.test(content)) {
          violations.push(`${file}: function ${name} (writes ${table}) uses is_admin_aal2() instead of is_admin_owner_aal2()`);
        }
      }
    }

    if (violations.length > 0) {
      assert.fail(
        `Found ${violations.length} insecure security definer function(s):\n${violations.join("\n")}\n\n` +
        `Write functions must check is_admin_owner_aal2(), not is_admin_aal2().\n` +
        `Viewers must not be able to call functions that mutate protected tables.`
      );
    }
  });

  it("admin_roles.sql defines is_admin_owner_aal2() before using it", () => {
    const content = readFileSync(path.join(SUPABASE_DIR, "admin_roles.sql"), "utf8");

    // Check that is_admin_owner_aal2() is defined
    const definePattern = /create\s+(?:or\s+replace\s+)?function\s+public\.is_admin_owner_aal2\(\)/i;
    assert.ok(definePattern.test(content), "admin_roles.sql must define is_admin_owner_aal2()");

    // Check that all write policies on protected tables use is_admin_owner_aal2()
    for (const table of PROTECTED_TABLES) {
      for (const op of WRITE_OPERATIONS) {
        const policyPattern = new RegExp(
          `create\\s+policy\\s+.*on\\s+public\\.${table}\\s+for\\s+${op}`,
          "gi"
        );
        const policies = content.match(policyPattern) || [];

        for (const policyMatch of policies) {
          // Find the full policy definition (up to the semicolon)
          const startIdx = content.indexOf(policyMatch);
          const endIdx = content.indexOf(";", startIdx);
          const fullPolicy = content.substring(startIdx, endIdx);

          // Check if it uses is_admin_owner_aal2() (write operations should)
          if (/(using|with\s+check)/i.test(fullPolicy)) {
            assert.ok(
              /is_admin_owner_aal2\(\)/.test(fullPolicy),
              `admin_roles.sql: ${table} ${op.toUpperCase()} policy must use is_admin_owner_aal2(), not is_admin_aal2(). Found:\n${fullPolicy}`
            );
          }
        }
      }
    }
  });

  it("order_received.sql admin_mark_received() uses is_admin_owner_aal2()", () => {
    const content = readFileSync(path.join(SUPABASE_DIR, "order_received.sql"), "utf8");

    // Check that admin_mark_received uses is_admin_owner_aal2()
    const functionPattern = /create\s+(?:or\s+replace\s+)?function\s+public\.admin_mark_received.*?end\s*\$fn\$;/is;
    const functionMatch = content.match(functionPattern);

    assert.ok(functionMatch, "admin_mark_received function should exist");

    const functionBody = functionMatch[0];
    assert.ok(
      /is_admin_owner_aal2\(\)/.test(functionBody),
      "admin_mark_received must check is_admin_owner_aal2(), not is_admin_aal2(). This is a WRITE operation."
    );
    assert.ok(
      !/is_admin_aal2\(\)/.test(functionBody) || /is_admin_owner_aal2\(\)/.test(functionBody),
      "admin_mark_received must not use is_admin_aal2() for authorization"
    );
  });

  it("order-email test path uses is_admin_owner_aal2 RPC", () => {
    const content = readFileSync(path.join(ROOT, "supabase/functions/order-email/index.ts"), "utf8");

    // Find the test email path (around "Send test email")
    const testEmailPattern = /test.*?adminCheck.*?is_admin_(?:aal2|owner_aal2)/is;
    const match = content.match(testEmailPattern);

    assert.ok(match, "order-email test path should check admin status");
    assert.ok(
      /is_admin_owner_aal2/.test(match[0]),
      "order-email test email path must use is_admin_owner_aal2 RPC, not is_admin_aal2. This is a side-effecting action."
    );
  });
});
