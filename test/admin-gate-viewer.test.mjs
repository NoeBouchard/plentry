// Viewer admin role tests: viewers can read but not write.
// readonly_admin.sql runs on PGlite to verify RLS policies.
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(ROOT, file), "utf8");

describe("Viewer admin role: admin_roles.sql on PGlite", () => {
  const rolesSql = read("supabase/admin_roles.sql");
  const FOUNDER_EMAIL = rolesSql.match(/where email = '([^']+)'/)[1];
  const FOUNDER = "00000000-0000-4000-8000-000000000001";
  const VIEWER = "00000000-0000-4000-8000-000000000002";
  const CUSTOMER = "00000000-0000-4000-8000-000000000003";

  let db;
  before(async () => {
    try {
      db = new PGlite();
      // Minimal schema for testing
      await db.exec(`
        create role anon nologin;
        create role authenticated nologin;
        create schema if not exists auth;
      create table if not exists auth.users (
        id uuid primary key,
        email text unique not null
      );
      insert into auth.users (id, email) values
        ('${FOUNDER}', '${FOUNDER_EMAIL}'),
        ('${VIEWER}', 'viewer@example.test'),
        ('${CUSTOMER}', 'customer@example.test');
      
      create or replace function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
      create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claims', true)::jsonb->>'sub', '')::uuid $$;
      create or replace function auth.role() returns text language sql stable as $$ select nullif(current_setting('request.jwt.claims', true)::jsonb->>'role', '') $$;
      
      create table if not exists public.profiles (
        id uuid primary key references auth.users(id),
        email text,
        name text,
        state jsonb,
        updated_at timestamptz
      );
      alter table public.profiles enable row level security;
      
      create table if not exists public.orders (
        id bigint generated always as identity primary key,
        user_id uuid not null references auth.users(id),
        name text,
        email text,
        store text,
        total numeric,
        status text default 'new',
        payment_status text default 'unpaid',
        created_at timestamptz default now()
      );
      alter table public.orders enable row level security;
      create policy "insert own orders" on public.orders for insert with check (auth.uid() = user_id);
      create policy "select own orders" on public.orders for select using (auth.uid() = user_id);
      
      create table if not exists public.meals (
        id bigint generated always as identity primary key,
        name text,
        reviewed_at timestamptz,
        created_by uuid
      );
      alter table public.meals enable row level security;
      
      create table if not exists public.ingredient_prices (
        id bigint generated always as identity primary key,
        meal_key text,
        store text,
        price_gbp numeric
      );
      alter table public.ingredient_prices enable row level security;
      create policy "read ingredient prices" on public.ingredient_prices for select using (true);
      
      create table if not exists public.order_messages (
        id bigint generated always as identity primary key,
        order_id bigint not null references public.orders(id),
        author_role text not null check (author_role in ('customer', 'ops')),
        body text not null,
        created_at timestamptz default now()
      );
      alter table public.order_messages enable row level security;
    `);
    
    // Insert test data BEFORE applying RLS policies
    await db.exec(`
      insert into public.orders (user_id, name, email, store, total, status, payment_status)
      values ('${CUSTOMER}', 'Test Customer', 'customer@example.test', 'Tesco', 50.00, 'new', 'authorized');
      
      insert into public.meals (name, reviewed_at) values ('Test Meal', now());
      insert into public.ingredient_prices (meal_key, store, price_gbp) values ('test', 'tesco', 1.50);
    `);
    
    // Apply admin_roles.sql (self-contained, defines everything needed)
    await db.exec(rolesSql);
    
    // Manually insert viewer admin (simulating the INSERT command from docs)
    await db.exec(`insert into public.admins (user_id, email, role) values ('${VIEWER}', 'viewer@example.test', 'viewer');`);
    } catch (e) {
      // Log error for debugging
      console.error('Setup failed:', e.message);
      throw e;
    }
  });

  it("founder row defaults to owner role", async () => {
    const r = await db.query("select email, role from public.admins where email = $1", [FOUNDER_EMAIL]);
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0].role, "owner");
  });

  it("viewer admin is inserted with viewer role", async () => {
    const r = await db.query("select email, role from public.admins where email = 'viewer@example.test'");
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0].role, "viewer");
  });

  it("is_admin_owner_aal2() returns true for owner at aal2", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${FOUNDER}","email":"${FOUNDER_EMAIL}","role":"authenticated","aal":"aal2"}';`);
    const r = await db.query("select public.is_admin_owner_aal2()");
    assert.equal(r.rows[0].is_admin_owner_aal2, true);
    await db.exec("reset request.jwt.claims;");
  });

  it("is_admin_owner_aal2() returns false for viewer at aal2", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${VIEWER}","email":"viewer@example.test","role":"authenticated","aal":"aal2"}';`);
    const r = await db.query("select public.is_admin_owner_aal2()");
    assert.equal(r.rows[0].is_admin_owner_aal2, false);
    await db.exec("reset request.jwt.claims;");
  });

  it("is_admin_aal2() returns true for both owner and viewer at aal2", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${FOUNDER}","email":"${FOUNDER_EMAIL}","role":"authenticated","aal":"aal2"}';`);
    let r = await db.query("select public.is_admin_aal2()");
    assert.equal(r.rows[0].is_admin_aal2, true);
    
    await db.exec(`set local request.jwt.claims = '{"sub":"${VIEWER}","email":"viewer@example.test","role":"authenticated","aal":"aal2"}';`);
    r = await db.query("select public.is_admin_aal2()");
    assert.equal(r.rows[0].is_admin_aal2, true);
    
    await db.exec("reset request.jwt.claims;");
  });

  it("viewer at aal2 can SELECT all orders", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${VIEWER}","email":"viewer@example.test","role":"authenticated","aal":"aal2"}';`);
    const r = await db.query("select * from public.orders");
    assert.ok(r.rows.length >= 1, "viewer can read orders");
    await db.exec("reset request.jwt.claims;");
  });

  it("viewer at aal2 cannot UPDATE orders", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${VIEWER}","email":"viewer@example.test","role":"authenticated","aal":"aal2"}';`);
    const r = await db.query("update public.orders set status = 'delivered' where user_id = $1 returning *", [CUSTOMER]);
    assert.equal(r.rows.length, 0, "viewer cannot update orders");
    await db.exec("reset request.jwt.claims;");
  });

  it("owner at aal2 can UPDATE orders", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${FOUNDER}","email":"${FOUNDER_EMAIL}","role":"authenticated","aal":"aal2"}';`);
    const r = await db.query("update public.orders set status = 'ordered' where user_id = $1 returning *", [CUSTOMER]);
    assert.equal(r.rows.length, 1, "owner can update orders");
    await db.exec("reset request.jwt.claims;");
  });

  it("viewer at aal2 can SELECT meals including drafts", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${VIEWER}","email":"viewer@example.test","role":"authenticated","aal":"aal2"}';`);
    const r = await db.query("select * from public.meals");
    assert.ok(r.rows.length >= 1, "viewer can read meals");
    await db.exec("reset request.jwt.claims;");
  });

  it("viewer at aal2 cannot INSERT meals", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${VIEWER}","email":"viewer@example.test","role":"authenticated","aal":"aal2"}';`);
    await assert.rejects(
      async () => db.query("insert into public.meals (name) values ('Viewer Meal')"),
      /new row violates row-level security policy/,
      "viewer cannot insert meals"
    );
    await db.exec("reset request.jwt.claims;");
  });

  it("viewer at aal2 cannot UPDATE meals", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${VIEWER}","email":"viewer@example.test","role":"authenticated","aal":"aal2"}';`);
    const r = await db.query("update public.meals set reviewed_at = now() returning *");
    assert.equal(r.rows.length, 0, "viewer cannot update meals");
    await db.exec("reset request.jwt.claims;");
  });

  it("owner at aal2 can INSERT and UPDATE meals", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${FOUNDER}","email":"${FOUNDER_EMAIL}","role":"authenticated","aal":"aal2"}';`);
    let r = await db.query("insert into public.meals (name) values ('Owner Meal') returning *");
    assert.equal(r.rows.length, 1, "owner can insert meals");
    
    r = await db.query("update public.meals set reviewed_at = now() where name = 'Owner Meal' returning *");
    assert.equal(r.rows.length, 1, "owner can update meals");
    await db.exec("reset request.jwt.claims;");
  });

  it("viewer at aal2 cannot INSERT ingredient_prices", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${VIEWER}","email":"viewer@example.test","role":"authenticated","aal":"aal2"}';`);
    await assert.rejects(
      async () => db.query("insert into public.ingredient_prices (meal_key, store, price_gbp) values ('viewer_test', 'tesco', 2.00)"),
      /new row violates row-level security policy/,
      "viewer cannot insert ingredient_prices"
    );
    await db.exec("reset request.jwt.claims;");
  });

  it("viewer at aal2 cannot UPDATE ingredient_prices", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${VIEWER}","email":"viewer@example.test","role":"authenticated","aal":"aal2"}';`);
    const r = await db.query("update public.ingredient_prices set price_gbp = 3.00 returning *");
    assert.equal(r.rows.length, 0, "viewer cannot update ingredient_prices");
    await db.exec("reset request.jwt.claims;");
  });

  it("viewer at aal2 cannot DELETE ingredient_prices", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${VIEWER}","email":"viewer@example.test","role":"authenticated","aal":"aal2"}';`);
    const r = await db.query("delete from public.ingredient_prices returning *");
    assert.equal(r.rows.length, 0, "viewer cannot delete ingredient_prices");
    await db.exec("reset request.jwt.claims;");
  });

  it("owner at aal2 can INSERT, UPDATE, DELETE ingredient_prices", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${FOUNDER}","email":"${FOUNDER_EMAIL}","role":"authenticated","aal":"aal2"}';`);
    let r = await db.query("insert into public.ingredient_prices (meal_key, store, price_gbp) values ('owner_test', 'tesco', 2.50) returning *");
    assert.equal(r.rows.length, 1, "owner can insert ingredient_prices");
    
    r = await db.query("update public.ingredient_prices set price_gbp = 3.50 where meal_key = 'owner_test' returning *");
    assert.equal(r.rows.length, 1, "owner can update ingredient_prices");
    
    r = await db.query("delete from public.ingredient_prices where meal_key = 'owner_test' returning *");
    assert.equal(r.rows.length, 1, "owner can delete ingredient_prices");
    await db.exec("reset request.jwt.claims;");
  });

  it("viewer at aal2 can SELECT order_messages", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${VIEWER}","email":"viewer@example.test","role":"authenticated","aal":"aal2"}';`);
    const r = await db.query("select * from public.order_messages");
    // Should return 0 or more rows without error
    assert.ok(Array.isArray(r.rows), "viewer can read order_messages");
    await db.exec("reset request.jwt.claims;");
  });

  it("viewer at aal2 cannot INSERT order_messages as ops", async () => {
    const orderId = (await db.query("select id from public.orders limit 1")).rows[0].id;
    await db.exec(`set local request.jwt.claims = '{"sub":"${VIEWER}","email":"viewer@example.test","role":"authenticated","aal":"aal2"}';`);
    await assert.rejects(
      async () => db.query("insert into public.order_messages (order_id, author_role, body) values ($1, 'ops', 'Test message')", [orderId]),
      /new row violates row-level security policy/,
      "viewer cannot insert order_messages as ops"
    );
    await db.exec("reset request.jwt.claims;");
  });

  it("owner at aal2 can INSERT order_messages as ops", async () => {
    const orderId = (await db.query("select id from public.orders limit 1")).rows[0].id;
    await db.exec(`set local request.jwt.claims = '{"sub":"${FOUNDER}","email":"${FOUNDER_EMAIL}","role":"authenticated","aal":"aal2"}';`);
    const r = await db.query("insert into public.order_messages (order_id, author_role, body) values ($1, 'ops', 'Owner message') returning *", [orderId]);
    assert.equal(r.rows.length, 1, "owner can insert order_messages as ops");
    await db.exec("reset request.jwt.claims;");
  });

  it("viewer at aal1 gets no writes (same as aal2)", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${VIEWER}","email":"viewer@example.test","role":"authenticated","aal":"aal1"}';`);
    const r = await db.query("update public.orders set status = 'delivered' returning *");
    assert.equal(r.rows.length, 0, "viewer at aal1 cannot update orders");
    await db.exec("reset request.jwt.claims;");
  });

  it("customer at aal2 is not admin and cannot read other orders", async () => {
    await db.exec(`set local request.jwt.claims = '{"sub":"${CUSTOMER}","email":"customer@example.test","role":"authenticated","aal":"aal2"}';`);
    const r = await db.query("select public.is_admin_aal2()");
    assert.equal(r.rows[0].is_admin_aal2, false, "customer is not admin");
    
    const orders = await db.query("select * from public.orders");
    assert.equal(orders.rows.length, 1, "customer sees only own order");
    assert.equal(orders.rows[0].user_id, CUSTOMER);
    await db.exec("reset request.jwt.claims;");
  });
});

describe("Viewer role: SQL file contracts", () => {
  const readonlySql = read("supabase/readonly_admin.sql");

  it("SQL file has no hardcoded e2e user_id in INSERT", () => {
    const hasHardcodedInsert = /insert\s+into\s+public\.admins.*values.*'[0-9a-f-]{36}'.*'viewer'/i.test(readonlySql);
    assert.equal(hasHardcodedInsert, false, "SQL file must not have hardcoded user_id INSERT");
  });

  it("SQL file documents the INSERT statement for e2e account", () => {
    assert.match(readonlySql, /insert into public\.admins.*select.*email.*'viewer'.*from auth\.users.*where email='hphy3mzv@mail\.grokbot\.com'/is, "INSERT statement documented");
  });

  it("SQL file documents the single-line DELETE revert", () => {
    assert.match(readonlySql, /delete from public\.admins where email='hphy3mzv@mail\.grokbot\.com'/i, "DELETE revert documented");
  });

  it("SQL file mentions role check includes both owner and viewer", () => {
    assert.match(readonlySql, /check.*role in.*'owner'.*'viewer'/i, "role check documented");
  });

  it("SQL file is idempotent with one transaction", () => {
    assert.match(readonlySql, /begin;/, "has BEGIN");
    assert.match(readonlySql, /commit;/, "has COMMIT");
    const beginCount = (readonlySql.match(/begin;/gi) || []).length;
    const commitCount = (readonlySql.match(/commit;/gi) || []).length;
    assert.equal(beginCount, 1, "exactly one BEGIN");
    assert.equal(commitCount, 1, "exactly one COMMIT");
  });
});

describe("Viewer role: client-side checks", () => {
  const indexHtml = read("index.html");

  it("isAdminOwner() function exists", () => {
    assert.match(indexHtml, /function isAdminOwner\(\)/);
  });

  it("isAdminOwner() checks adminRole === 'owner'", () => {
    assert.match(indexHtml, /isAdminOwner\(\)\{return isAdmin\(\)&&adminRole===('|")owner\1\}/);
  });

  it("checkAdminStatus fetches role from admins table", () => {
    assert.match(indexHtml, /select\(.*role.*\).*admins/);
  });

  it("write functions check isAdminOwner() not isAdmin()", () => {
    const writeFunctions = [
      "adminConfirmSlot",
      "adminSaveSlot",
      "adminSetStatus",
      "adminCapture",
      "adminMarkReceived",
      "adminVerifyMeal",
      "adminSendTestEmail",
      "saveNewIngredient",
      "saveIngredientGroup",
    ];
    for (const fn of writeFunctions) {
      const match = new RegExp(`function ${fn}\\([^)]*\\)\\{[^}]*if\\([^)]*!isAdminOwner\\(\\)[^)]*\\)return`, "s");
      assert.match(indexHtml, match, `${fn} checks isAdminOwner()`);
    }
  });

  it("status bar buttons disable for viewers", () => {
    assert.match(indexHtml, /unpaid\|\|!isAdminOwner\(\)\?"disabled":""/);
  });

  it("Verify & publish button only shows for owners", () => {
    assert.match(indexHtml, /isAdminOwner\(\)\?.*Verify.*publish/);
  });

  it("Edit meal button only shows for owners", () => {
    assert.match(indexHtml, /isAdminOwner\(\)\?.*openMealEditor/);
  });
});
