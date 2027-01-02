import type { Db } from './db.js';

/**
 * Schema migrations, applied in order at startup (under an advisory lock, so
 * several Cloud Run instances starting together don't race). Append new
 * entries; never edit an applied one.
 */
const MIGRATIONS: string[] = [
  // 1: accounts, sessions, saved beaches, neighbors
  `
  CREATE TABLE users (
    id UUID PRIMARY KEY,
    provider TEXT NOT NULL,            -- 'google' | 'apple' ('dev' only in local dev)
    provider_sub TEXT NOT NULL,        -- the provider's stable user id
    name TEXT NOT NULL DEFAULT '',     -- first name, for neighbors to see
    neighbor_code TEXT NOT NULL UNIQUE,
    created_at BIGINT NOT NULL,
    UNIQUE (provider, provider_sub)
  );

  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,       -- SHA-256 of the bearer token
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL
  );
  CREATE INDEX sessions_user ON sessions (user_id);

  CREATE TABLE beaches (
    user_id UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    location TEXT NOT NULL,            -- real beach id (src/world/locations.ts)
    nx INTEGER NOT NULL,
    ny INTEGER NOT NULL,
    version INTEGER NOT NULL,
    updated_at BIGINT NOT NULL,
    sand BYTEA NOT NULL                -- src/sim/sandCodec.ts format
  );

  -- the beaches on either side of yours
  CREATE TABLE neighbors (
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    side TEXT NOT NULL CHECK (side IN ('left', 'right')),
    neighbor_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (user_id, side),
    CHECK (user_id <> neighbor_id)
  );
  CREATE INDEX neighbors_of ON neighbors (neighbor_id);
  `,
  // 2: inventory. Free items (rocks, driftwood) need no rows; this holds what
  // a person owns of everything else: bought, won from a pull, or given at an
  // event. Rows are only ever written by the server (purchases, pulls).
  `
  CREATE TABLE inventory (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    item_id TEXT NOT NULL,             -- src/world/items.ts
    quantity INTEGER NOT NULL CHECK (quantity >= 0),
    source TEXT NOT NULL CHECK (source IN ('shop', 'event', 'pull', 'gift')),
    acquired_at BIGINT NOT NULL,
    expires_at BIGINT                  -- NULL: yours for good
  );
  CREATE INDEX inventory_user ON inventory (user_id);
  `,
  // 3: pulls (claw machine / mystery boxes). One row per draw; the primary
  // key makes "one free pull per day" hold even with two requests at once.
  `
  CREATE TABLE pulls (
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    pool TEXT NOT NULL,
    day TEXT NOT NULL,                 -- UTC date, YYYY-MM-DD
    item_id TEXT NOT NULL,
    rarity TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (user_id, pool, day)
  );
  `,
  // 4: favorite beaches (anyone's, found by code or down the shore)
  `
  CREATE TABLE favorites (
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    fav_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (user_id, fav_id),
    CHECK (user_id <> fav_id)
  );
  `,
  // 5: mutual neighbors on one global beachfront. A link is two rows (my
  // left is you, your right is me); it's made only when the other person
  // accepts a request. Old one-way picks become pending requests.
  `
  CREATE TABLE neighbor_requests (
    from_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    to_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    side TEXT NOT NULL CHECK (side IN ('left', 'right')), -- where to_id would go on from_id's beach
    created_at BIGINT NOT NULL,
    PRIMARY KEY (from_id, side),
    CHECK (from_id <> to_id)
  );
  CREATE INDEX neighbor_requests_to ON neighbor_requests (to_id);
  INSERT INTO neighbor_requests (from_id, to_id, side, created_at)
    SELECT n.user_id, n.neighbor_id, n.side, n.created_at FROM neighbors n
     WHERE NOT EXISTS (SELECT 1 FROM neighbors m
                        WHERE m.user_id = n.neighbor_id AND m.neighbor_id = n.user_id AND m.side <> n.side);
  DELETE FROM neighbors n
   WHERE NOT EXISTS (SELECT 1 FROM neighbors m
                      WHERE m.user_id = n.neighbor_id AND m.neighbor_id = n.user_id AND m.side <> n.side);
  -- nobody is on two people's same side
  CREATE UNIQUE INDEX neighbors_once ON neighbors (neighbor_id, side);
  CREATE INDEX users_created ON users (created_at, id);
  `,
  // 6: the claw machine's wait grows with each go (5 min, doubling, up to a
  // day) instead of one go per day. pull_state holds when you're free next;
  // pulls becomes a plain history.
  `
  CREATE TABLE pull_state (
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    pool TEXT NOT NULL,
    count INTEGER NOT NULL,            -- goes so far
    next_at BIGINT NOT NULL,           -- free again at (ms)
    PRIMARY KEY (user_id, pool)
  );
  ALTER TABLE pulls DROP CONSTRAINT pulls_pkey;
  ALTER TABLE pulls ADD PRIMARY KEY (user_id, pool, created_at);
  -- people who already played: carry their count on; their next go follows the new rule
  INSERT INTO pull_state (user_id, pool, count, next_at)
    SELECT user_id, pool, COUNT(*),
           MAX(created_at) + LEAST(86400000, 300000 * POWER(2, COUNT(*) - 1))::bigint
      FROM pulls GROUP BY user_id, pool;
  `,
  // 7: more than one beach (docs/MULTI_BEACH.md). The beach becomes the unit:
  // it has the code, the sand and the neighbor links; the user owns beaches.
  // A person's home beach takes their user id as its id, so every existing
  // link, request and favorite (which held user ids) now names their home
  // beach without moving any data.
  `
  CREATE TABLE beach (
    id UUID PRIMARY KEY,
    owner_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    home BOOLEAN NOT NULL DEFAULT false,
    on_shore BOOLEAN NOT NULL DEFAULT true,
    location TEXT,
    nx INTEGER,
    ny INTEGER,
    version INTEGER NOT NULL DEFAULT 0,
    updated_at BIGINT,
    sand BYTEA,
    items JSONB NOT NULL DEFAULT '{}',  -- how many of each non-free item are on it
    created_at BIGINT NOT NULL
  );
  -- (one home per owner is kept by the app: moving home is a single UPDATE)
  CREATE INDEX beach_owner ON beach (owner_id);
  CREATE INDEX beach_created ON beach (created_at, id);
  INSERT INTO beach (id, owner_id, code, home, location, nx, ny, version, updated_at, sand, created_at)
    SELECT u.id, u.id, u.neighbor_code, true, b.location, b.nx, b.ny, COALESCE(b.version, 0), b.updated_at, b.sand, u.created_at
      FROM users u LEFT JOIN beaches b ON b.user_id = u.id;

  ALTER TABLE neighbors DROP CONSTRAINT neighbors_user_id_fkey;
  ALTER TABLE neighbors DROP CONSTRAINT neighbors_neighbor_id_fkey;
  ALTER TABLE neighbors RENAME COLUMN user_id TO beach_id;
  ALTER TABLE neighbors RENAME COLUMN neighbor_id TO neighbor_beach_id;
  ALTER TABLE neighbors ADD FOREIGN KEY (beach_id) REFERENCES beach (id) ON DELETE CASCADE;
  ALTER TABLE neighbors ADD FOREIGN KEY (neighbor_beach_id) REFERENCES beach (id) ON DELETE CASCADE;

  ALTER TABLE neighbor_requests DROP CONSTRAINT neighbor_requests_from_id_fkey;
  ALTER TABLE neighbor_requests DROP CONSTRAINT neighbor_requests_to_id_fkey;
  ALTER TABLE neighbor_requests RENAME COLUMN from_id TO from_beach;
  ALTER TABLE neighbor_requests RENAME COLUMN to_id TO to_beach;
  ALTER TABLE neighbor_requests ADD FOREIGN KEY (from_beach) REFERENCES beach (id) ON DELETE CASCADE;
  ALTER TABLE neighbor_requests ADD FOREIGN KEY (to_beach) REFERENCES beach (id) ON DELETE CASCADE;

  ALTER TABLE favorites DROP CONSTRAINT favorites_fav_id_fkey;
  ALTER TABLE favorites RENAME COLUMN fav_id TO beach_id;
  ALTER TABLE favorites ADD FOREIGN KEY (beach_id) REFERENCES beach (id) ON DELETE CASCADE;

  -- the old one-beach-per-user table stays one release, unused, then goes
  ALTER TABLE beaches RENAME TO beaches_v1;
  `,
  // 8: purchases. One row per store transaction (unique, so a receipt can't be
  // used twice); the items it granted point back at it, so a refund can take
  // them away again.
  `
  CREATE TABLE purchases (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    store TEXT NOT NULL CHECK (store IN ('apple', 'google', 'dev')),
    transaction_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    environment TEXT NOT NULL,
    purchased_at BIGINT NOT NULL,
    granted_at BIGINT NOT NULL,
    refunded_at BIGINT,
    UNIQUE (store, transaction_id)
  );
  CREATE INDEX purchases_user ON purchases (user_id);
  ALTER TABLE inventory ADD COLUMN purchase_id BIGINT REFERENCES purchases (id) ON DELETE SET NULL;
  `,
  // 9: gifts. Who gave what to whom (for the rate limit and for disputes);
  // the transfer itself lives in the inventory rows (source 'gift').
  `
  CREATE TABLE gifts (
    id BIGSERIAL PRIMARY KEY,
    from_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    to_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    item_id TEXT NOT NULL,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX gifts_from ON gifts (from_id, created_at);
  `,
  // 10: the leaderboard (BACKEND.md, "Leaderboard"). star_first keeps when
  // each person first starred each beach, and survives un-starring, so
  // un-starring and starring again can't make a star look new on "rising".
  // Existing stars count from when they were made.
  `
  CREATE TABLE star_first (
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    beach_id UUID NOT NULL REFERENCES beach (id) ON DELETE CASCADE,
    at BIGINT NOT NULL,
    PRIMARY KEY (user_id, beach_id)
  );
  INSERT INTO star_first (user_id, beach_id, at) SELECT user_id, beach_id, created_at FROM favorites;
  CREATE INDEX favorites_beach ON favorites (beach_id);
  `,
  // 11: digging finds (docs/DIGGING_FINDS.md). One row per person: how many
  // buried items they dug up today (UTC), and when they last rolled, so a
  // fast client can't spin the roll. The finds themselves are logged in
  // `pulls` (pool 'dig') and granted in `inventory` (source 'pull').
  `
  CREATE TABLE dig_state (
    user_id UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    day TEXT NOT NULL,                 -- UTC date of the last roll, YYYY-MM-DD
    finds INTEGER NOT NULL DEFAULT 0 CHECK (finds >= 0),
    last_roll_at BIGINT NOT NULL DEFAULT 0
  );
  `,

  // 12: gift cards, promo codes and account credit (docs/GIFT_CARDS_PROMOS.md).
  // A gift card is prepaid credit: redeeming it moves its whole value into
  // the player's account credit, which buys products server-side. The card
  // code is a bearer credential, so only its HMAC (under GIFT_CODE_PEPPER)
  // is stored — never the code itself. Promo codes are public marketing
  // codes, so they are stored as typed (normalized upper case).
  `
  ALTER TABLE users ADD COLUMN email TEXT;
  ALTER TABLE users ADD COLUMN credit_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0);

  CREATE TABLE gift_cards (
    id UUID PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,      -- HMAC-SHA-256 of the code; the code itself is never stored
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'redeemed', 'disabled')),
    issued_by UUID REFERENCES users (id) ON DELETE SET NULL,  -- NULL: issued by the CLI token
    issued_at BIGINT NOT NULL,
    expires_at BIGINT,                   -- NULL: never expires
    redeemed_by UUID REFERENCES users (id) ON DELETE SET NULL,
    redeemed_at BIGINT,
    note TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX gift_cards_status ON gift_cards (status, issued_at DESC);

  CREATE TABLE promo_codes (
    code TEXT PRIMARY KEY,               -- normalized upper case, e.g. LAUNCH20
    kind TEXT NOT NULL CHECK (kind IN ('percent', 'fixed')),
    value INTEGER NOT NULL CHECK (value > 0),  -- percent 1-100, or USD cents off
    applies_to TEXT,                     -- NULL: any product; otherwise one product id
    max_uses INTEGER CHECK (max_uses IS NULL OR max_uses > 0),
    uses INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0),
    active BOOLEAN NOT NULL DEFAULT true,
    created_by UUID REFERENCES users (id) ON DELETE SET NULL,  -- NULL: created by the CLI token
    created_at BIGINT NOT NULL,
    expires_at BIGINT                    -- NULL: never expires
  );

  CREATE TABLE promo_uses (
    id BIGSERIAL PRIMARY KEY,
    code TEXT NOT NULL REFERENCES promo_codes (code),
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    product_id TEXT NOT NULL,
    discount_cents INTEGER NOT NULL CHECK (discount_cents >= 0),
    created_at BIGINT NOT NULL
  );
  CREATE INDEX promo_uses_code ON promo_uses (code, created_at DESC);

  -- every movement of account credit, so a balance can always be explained
  CREATE TABLE credit_ledger (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('gift_card', 'spend')),
    amount_cents INTEGER NOT NULL,       -- signed: +credit in, -credit out
    ref TEXT NOT NULL,                   -- gift card id, or product id
    created_at BIGINT NOT NULL
  );
  CREATE INDEX credit_ledger_user ON credit_ledger (user_id, created_at DESC);

  -- who did what in the admin console / CLI (never holds a code value)
  CREATE TABLE admin_audit (
    id BIGSERIAL PRIMARY KEY,
    actor TEXT NOT NULL,                 -- admin user id, or 'cli-token'
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    detail JSONB NOT NULL DEFAULT '{}',
    created_at BIGINT NOT NULL
  );
  CREATE INDEX admin_audit_created ON admin_audit (created_at DESC);
  `,


  // 13: checkpoints (docs/CHECKPOINTS.md): named copies of your beaches,
  // restorable onto any of them if your bag covers the things on it. The
  // epoch goes up on each restore, so a device still showing the old sand
  // can't save it back over the restored beach.
  `
  CREATE TABLE checkpoints (
    id UUID PRIMARY KEY,
    owner_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('named', 'auto')),   -- auto: "before restoring"
    source TEXT NOT NULL CHECK (source IN ('beach', 'import')),
    from_beach UUID REFERENCES beach (id) ON DELETE SET NULL,
    from_name TEXT NOT NULL DEFAULT '',
    location TEXT,
    nx INTEGER NOT NULL,
    ny INTEGER NOT NULL,
    sand BYTEA NOT NULL,                                    -- src/sim/sandCodec.ts format
    bytes INTEGER NOT NULL,
    items JSONB NOT NULL DEFAULT '{}',                      -- counted by the server
    objects INTEGER NOT NULL,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX checkpoints_owner ON checkpoints (owner_id, created_at DESC);
  CREATE UNIQUE INDEX checkpoints_one_auto ON checkpoints (from_beach) WHERE kind = 'auto';
  ALTER TABLE beach ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
  `,

  // 14: the admin console is its own app (adminServer.ts): it signs in with
  // Google itself and keeps its own sessions (an HttpOnly cookie holding a
  // random token; only its SHA-256 is stored), separate from players'
  // sessions. The email is checked against ADMIN_EMAILS on every request, so
  // taking someone off the list locks them out at once. From here on
  // admin_audit.actor is the admin's email ('cli-token' for the CLI).
  `
  CREATE TABLE admin_sessions (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL
  );
  CREATE INDEX admin_sessions_expires ON admin_sessions (expires_at);
  `,

  // 15: web checkout through Xsolla (docs/WEB_PAYMENTS.md). One row per
  // checkout attempt, so every web payment traces back to a player, a
  // product and a price. Fulfilment reuses purchases + inventory: a paid
  // order becomes a purchases row (store 'xsolla', transaction_id = Xsolla's
  // order id), so the UNIQUE (store, transaction_id) guard makes a retried
  // webhook grant nothing the second time, and refunds go through the same
  // refund() as the app stores.
  `
  ALTER TABLE purchases DROP CONSTRAINT purchases_store_check;
  ALTER TABLE purchases ADD CONSTRAINT purchases_store_check CHECK (store IN ('apple', 'google', 'dev', 'xsolla'));

  CREATE TABLE web_orders (
    id UUID PRIMARY KEY,                 -- ours; Xsolla's settings.external_id
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    product_id TEXT NOT NULL,
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),  -- the server's USD price
    currency TEXT NOT NULL DEFAULT 'USD',
    provider TEXT NOT NULL DEFAULT 'xsolla',
    provider_order_id TEXT UNIQUE,       -- Xsolla's order id, from the token response
    sandbox BOOLEAN NOT NULL DEFAULT false,
    status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'paid', 'refunded', 'canceled')),
    created_at BIGINT NOT NULL,
    paid_at BIGINT
  );
  CREATE INDEX web_orders_user ON web_orders (user_id, created_at DESC);
  `,

  // 16: unique items: one owner in the whole game (BACKLOG "Unique items").
  // A draw claims the item here first; if someone already owns it, the draw
  // gives something else. Gifting moves the owner. found_by is the first
  // finder's name, shown on the item. Existing ones are recorded earliest
  // first (anyone who already has one keeps it).
  `
  CREATE TABLE unique_items (
    item_id TEXT PRIMARY KEY,
    owner_id UUID REFERENCES users (id) ON DELETE SET NULL,  -- NULL: findable again
    found_by TEXT NOT NULL,
    found_at BIGINT NOT NULL
  );
  INSERT INTO unique_items (item_id, owner_id, found_by, found_at)
  SELECT DISTINCT ON (i.item_id) i.item_id, i.user_id, u.name, i.acquired_at
    FROM inventory i JOIN users u ON u.id = i.user_id
   WHERE i.item_id IN ('nautilus') AND i.quantity > 0
   ORDER BY i.item_id, i.acquired_at;
  `,

  // 17: partial indexes for beechshore.com lists, place pages, counts and
  // sitemap at scale (docs/SHORE_SITE.md, "Not done yet").
  `
  CREATE INDEX IF NOT EXISTS beach_public_updated
    ON beach (updated_at DESC, id)
    WHERE on_shore AND sand IS NOT NULL;
  CREATE INDEX IF NOT EXISTS beach_public_location
    ON beach (location, updated_at DESC, id)
    WHERE on_shore AND sand IS NOT NULL;
  `,

  // 18: multi-provider identities and one-time account link codes (docs/STEAM.md).
  // One beech user can hold Google, Apple, and Steam identities so beaches,
  // inventory, purchases, and neighbors sync across web, mobile, and Steam.
  `
  CREATE TABLE user_identities (
    provider TEXT NOT NULL,
    provider_sub TEXT NOT NULL,
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (provider, provider_sub)
  );
  CREATE INDEX user_identities_user ON user_identities (user_id);
  INSERT INTO user_identities (provider, provider_sub, user_id, created_at)
    SELECT provider, provider_sub, id, created_at FROM users
    ON CONFLICT DO NOTHING;

  CREATE TABLE account_link_codes (
    code_hash TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL
  );
  CREATE INDEX account_link_codes_user ON account_link_codes (user_id);
  `,

  // 19: Steam Wallet microtransactions (ISteamMicroTxn, docs/STEAM.md).
  // Steam InitTxn requires a numeric 64-bit orderid (BIGSERIAL). Fulfilment
  // reuses purchases (store = 'steam', transaction_id = trans_id) + inventory.
  `
  ALTER TABLE purchases DROP CONSTRAINT purchases_store_check;
  ALTER TABLE purchases ADD CONSTRAINT purchases_store_check CHECK (store IN ('apple', 'google', 'dev', 'xsolla', 'steam'));

  CREATE TABLE steam_orders (
    order_id BIGSERIAL PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    steam_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    currency TEXT NOT NULL DEFAULT 'USD',
    trans_id TEXT UNIQUE,
    sandbox BOOLEAN NOT NULL DEFAULT false,
    status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'paid', 'refunded', 'canceled')),
    created_at BIGINT NOT NULL,
    paid_at BIGINT
  );
  CREATE INDEX steam_orders_user ON steam_orders (user_id, created_at DESC);
  `,

  // 20: community item submissions (beechshore.com/submit), approval queue
  // (admin console), and 30% creator royalty credits on purchases.
  // Credits are non-cashable beech account credit (users.credit_cents),
  // logged in credit_ledger as 'creator_royalty'. creator_royalties enforces
  // idempotency per purchase_ref so retries never double-pay.
  `
  ALTER TABLE credit_ledger DROP CONSTRAINT credit_ledger_kind_check;
  ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_kind_check
    CHECK (kind IN ('gift_card', 'spend', 'creator_royalty', 'creator_royalty_refund'));
  ALTER TABLE users ADD COLUMN creator_credit_debt_cents INTEGER NOT NULL DEFAULT 0 CHECK (creator_credit_debt_cents >= 0);

  CREATE TABLE item_submission_sessions (
    token_hash TEXT PRIMARY KEY,
    session_hash TEXT NOT NULL REFERENCES sessions (token_hash) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL
  );
  CREATE INDEX item_submission_sessions_expiry ON item_submission_sessions (expires_at);
  CREATE INDEX item_submission_sessions_parent ON item_submission_sessions (session_hash);

  CREATE TABLE item_submissions (
    id UUID PRIMARY KEY,
    submitter_user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    submitter_beach_code TEXT NOT NULL,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    behavior TEXT NOT NULL CHECK (behavior IN ('fixed', 'tumble', 'float', 'rock')),
    size_min DOUBLE PRECISION NOT NULL CHECK (size_min > 0),
    size_max DOUBLE PRECISION NOT NULL CHECK (size_max >= size_min),
    fixed_size BOOLEAN NOT NULL DEFAULT true,
    proposed_price_cents INTEGER NOT NULL CHECK (proposed_price_cents >= 0 AND proposed_price_cents <= 99999),
    proposed_frequency TEXT NOT NULL CHECK (proposed_frequency IN ('shop', 'limited', 'common', 'uncommon', 'rare', 'legendary', 'unique')),
    frequency_note TEXT NOT NULL DEFAULT '',
    asset_format TEXT NOT NULL CHECK (asset_format IN ('beech-json', 'glb', 'gltf', 'ts')),
    asset_filename TEXT NOT NULL,
    asset_mime TEXT NOT NULL,
    asset_bytes BYTEA NOT NULL,
    asset_size INTEGER NOT NULL CHECK (asset_size > 0),
    asset_summary JSONB NOT NULL DEFAULT '{}',
    preview_mime TEXT,
    preview_bytes BYTEA,
    terms_accepted BOOLEAN NOT NULL CHECK (terms_accepted = true),
    terms_version TEXT NOT NULL,
    terms_accepted_at BIGINT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    approved_price_cents INTEGER CHECK (approved_price_cents IS NULL OR approved_price_cents >= 0),
    approved_frequency TEXT CHECK (approved_frequency IS NULL OR approved_frequency IN ('shop', 'limited', 'common', 'uncommon', 'rare', 'legendary', 'unique')),
    product_id TEXT UNIQUE,
    item_id TEXT,
    approved_item JSONB,
    replacement_filename TEXT,
    replacement_bytes BYTEA,
    admin_note TEXT NOT NULL DEFAULT '',
    reviewed_by TEXT,
    reviewed_at BIGINT,
    sales_count INTEGER NOT NULL DEFAULT 0 CHECK (sales_count >= 0),
    total_credit_earned_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_credit_earned_cents >= 0),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE INDEX item_submissions_status ON item_submissions (status, created_at DESC);
  CREATE INDEX item_submissions_user ON item_submissions (submitter_user_id, created_at DESC);

  CREATE TABLE creator_price_history (
    id BIGSERIAL PRIMARY KEY,
    submission_id UUID NOT NULL REFERENCES item_submissions (id) ON DELETE CASCADE,
    price_cents INTEGER CHECK (price_cents > 0),
    changed_at BIGINT NOT NULL
  );
  CREATE INDEX creator_price_history_at ON creator_price_history (submission_id, changed_at DESC, id DESC);

  ALTER TABLE web_orders ADD COLUMN creator_submission_id UUID REFERENCES item_submissions (id) ON DELETE SET NULL;
  ALTER TABLE steam_orders ADD COLUMN creator_submission_id UUID REFERENCES item_submissions (id) ON DELETE SET NULL;
  CREATE INDEX web_orders_creator_submission ON web_orders (creator_submission_id) WHERE creator_submission_id IS NOT NULL;
  CREATE INDEX steam_orders_creator_submission ON steam_orders (creator_submission_id) WHERE creator_submission_id IS NOT NULL;

  CREATE TABLE creator_royalties (
    id BIGSERIAL PRIMARY KEY,
    submission_id UUID NOT NULL REFERENCES item_submissions (id) ON DELETE CASCADE,
    creator_user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    buyer_user_id UUID REFERENCES users (id) ON DELETE SET NULL,
    product_id TEXT NOT NULL,
    purchase_ref TEXT NOT NULL UNIQUE,
    store_purchase_id BIGINT UNIQUE REFERENCES purchases (id) ON DELETE SET NULL,
    sale_price_cents INTEGER NOT NULL CHECK (sale_price_cents >= 0),
    credit_cents INTEGER NOT NULL CHECK (credit_cents >= 0),
    refunded_at BIGINT,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX creator_royalties_creator ON creator_royalties (creator_user_id, created_at DESC);

  CREATE TABLE credit_shop_orders (
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    request_id UUID NOT NULL,
    product_id TEXT NOT NULL,
    promo_code TEXT,
    paid_cents INTEGER NOT NULL CHECK (paid_cents >= 0),
    discount_cents INTEGER NOT NULL CHECK (discount_cents >= 0),
    PRIMARY KEY (user_id, request_id)
  );
  `,

  // 21: resident beach pets, wild-feeding bond progress, and visitor feed log
  // (docs/ANIMALS.md, Phase 3). Kept out of the BCH3 sand blob so visitors
  // feeding a pet never race with the owner's device saving sand.
  `
  CREATE TABLE beach_pets (
    beach_id UUID PRIMARY KEY REFERENCES beach (id) ON DELETE CASCADE,
    species TEXT NOT NULL DEFAULT 'crab',
    name TEXT NOT NULL DEFAULT '',
    variant SMALLINT NOT NULL DEFAULT 0,
    source TEXT NOT NULL CHECK (source IN ('befriended', 'shop')),
    last_fed_at BIGINT NOT NULL,
    last_fed_by UUID REFERENCES users (id) ON DELETE SET NULL,
    fed_count INTEGER NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL
  );

  CREATE TABLE wild_feed_progress (
    beach_id UUID NOT NULL REFERENCES beach (id) ON DELETE CASCADE,
    species TEXT NOT NULL DEFAULT 'crab',
    feed_count INTEGER NOT NULL DEFAULT 0,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (beach_id, species)
  );

  CREATE TABLE pet_feed_log (
    id BIGSERIAL PRIMARY KEY,
    beach_id UUID NOT NULL REFERENCES beach (id) ON DELETE CASCADE,
    feeder_id UUID REFERENCES users (id) ON DELETE SET NULL,
    feeder_name TEXT NOT NULL DEFAULT '',
    fed_at BIGINT NOT NULL
  );
  CREATE INDEX pet_feed_log_beach_time ON pet_feed_log (beach_id, fed_at DESC);
  `,

  // 22: item catalog on beechshore.com (/items): one vote per person per
  // item, and signed-in comments on each item's page. Votes are a toggle
  // (the primary key makes one vote per person hold even with two requests
  // at once). Comments are plain text, newest first; only their author can
  // delete one (there is no admin delete from the game server — admin
  // identity lives in the separate admin console).
  `
  CREATE TABLE item_votes (
    item_id TEXT NOT NULL,             -- src/world/items.ts
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (item_id, user_id)
  );
  CREATE INDEX item_votes_user ON item_votes (user_id);

  CREATE TABLE item_comments (
    id UUID PRIMARY KEY,
    item_id TEXT NOT NULL,             -- src/world/items.ts
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX item_comments_item ON item_comments (item_id, created_at DESC, id DESC);
  `,

  // 23: the beach guide and invites (docs/INVITES_GUIDE.md). guide_steps:
  // which steps of the guide each person has done (once each; the gift goes
  // with the insert). referrals: who joined through whose invite link; when
  // the friend settles in, the referral takes the inviter's next rank, and
  // UNIQUE (inviter_id, reward_rank) keeps two friends settling at once from
  // taking the same rung. Rewards are inventory rows with source 'reward'.
  `
  ALTER TABLE inventory DROP CONSTRAINT inventory_source_check;
  ALTER TABLE inventory ADD CONSTRAINT inventory_source_check CHECK (source IN ('shop', 'event', 'pull', 'gift', 'reward'));

  CREATE TABLE guide_steps (
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    step TEXT NOT NULL,
    done_at BIGINT NOT NULL,
    PRIMARY KEY (user_id, step)
  );

  CREATE TABLE referrals (
    invitee_id UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    inviter_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    code TEXT NOT NULL,                  -- the code the link carried
    created_at BIGINT NOT NULL,
    qualified_at BIGINT,                 -- when the friend settled in
    reward_rank INTEGER,                 -- 1 = the inviter's first settled friend
    reward_item TEXT,                    -- what the inviter got (NULL past the cap)
    UNIQUE (inviter_id, reward_rank),
    CHECK (invitee_id <> inviter_id)
  );
  CREATE INDEX referrals_inviter ON referrals (inviter_id, created_at);
  `,

  // 24: visitors, the inbox and notifications (docs/INBOX_NOTIFICATIONS.md).
  // notes: what visitors write (private to the beach's owner; a deleted
  // sender's notes stay, unsigned). ratings: one per visitor per beach, in
  // shells. blocks: who can't reach you. reports: notes reported to the
  // admin. inbox: one row per thing that happened to you, written in the
  // same statement as the thing itself; stars and note-less ratings fold
  // into one row per beach per day (the partial unique index).
  `
  CREATE TABLE notes (
    id BIGSERIAL PRIMARY KEY,
    from_id UUID REFERENCES users (id) ON DELETE SET NULL,
    to_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    beach_id UUID REFERENCES beach (id) ON DELETE SET NULL,
    body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 280),
    quick BOOLEAN NOT NULL DEFAULT false,
    hidden_at BIGINT,                   -- hidden by the admin after a report
    created_at BIGINT NOT NULL
  );
  CREATE INDEX notes_from ON notes (from_id, created_at);

  CREATE TABLE ratings (
    rater_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    beach_id UUID NOT NULL REFERENCES beach (id) ON DELETE CASCADE,
    shells INTEGER NOT NULL CHECK (shells BETWEEN 1 AND 5),
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (rater_id, beach_id)
  );
  CREATE INDEX ratings_beach ON ratings (beach_id);

  CREATE TABLE blocks (
    blocker_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    blocked_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (blocker_id, blocked_id),
    CHECK (blocker_id <> blocked_id)
  );

  CREATE TABLE reports (
    id BIGSERIAL PRIMARY KEY,
    reporter_id UUID REFERENCES users (id) ON DELETE SET NULL,
    note_id BIGINT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    reason TEXT NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL,
    resolved_at BIGINT,
    resolution TEXT CHECK (resolution IN ('hidden', 'dismissed')),
    resolved_by TEXT
  );
  CREATE INDEX reports_open ON reports (created_at) WHERE resolved_at IS NULL;
  CREATE UNIQUE INDEX reports_once ON reports (reporter_id, note_id);

  CREATE TABLE inbox (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('visit', 'gift', 'neighbor_request', 'neighbor_linked', 'star', 'rating', 'invite_joined', 'invite_settled', 'system')),
    actor_id UUID REFERENCES users (id) ON DELETE SET NULL,
    beach_id UUID REFERENCES beach (id) ON DELETE CASCADE,
    item_id TEXT,
    shells INTEGER,
    note_id BIGINT REFERENCES notes (id) ON DELETE SET NULL,
    count INTEGER NOT NULL DEFAULT 1,
    day TEXT,                           -- batched rows: their UTC day
    payload JSONB NOT NULL DEFAULT '{}',
    created_at BIGINT NOT NULL,
    read_at BIGINT
  );
  CREATE INDEX inbox_user ON inbox (user_id, id DESC);
  CREATE INDEX inbox_unread ON inbox (user_id) WHERE read_at IS NULL;
  CREATE UNIQUE INDEX inbox_batch ON inbox (user_id, kind, beach_id, day) WHERE day IS NOT NULL;
  `,

  // 25: one active edit session per person (docs/EDIT_SESSIONS.md). A tab,
  // device or app claims an edit token when it opens your beach for
  // editing; a new claim replaces the token, fencing every older instance,
  // so only one instance can save at a time. One row per user: the token
  // itself is the lease, and last_seen_at is when the holder last proved
  // it is still there (the heartbeat; never used to expire a token — an
  // offline instance that is still the holder may save when it reconnects).
  `
  CREATE TABLE edit_sessions (
    user_id UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    token TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    last_seen_at BIGINT NOT NULL
  );
  `,

  // 26: live beaches (docs/LIVE_SIM.md). The sea keeps working while nobody
  // has a beach open: the server catches it up when it's next read.
  // simulated_until: the sand is as the sea left it up to then (a save, or
  // the last catch-up). here_until: the owner's app has the beach open and
  // is simulating it itself (a heartbeat), so no catch-up meanwhile.
  // owner_seen_at: the owner last opened it ("while you were away").
  // beach_events: one row per catch-up that changed something. A 'tide'
  // checkpoint: the beach just before a long catch-up ("Before the tide"),
  // one per beach, not counted toward the limits.
  `
  ALTER TABLE beach ADD COLUMN simulated_until BIGINT;
  ALTER TABLE beach ADD COLUMN here_until BIGINT;
  ALTER TABLE beach ADD COLUMN owner_seen_at BIGINT;
  ALTER TABLE beach ADD COLUMN viewed_until BIGINT;    -- someone else is looking at it (the owner's app saves more often)

  CREATE TABLE beach_events (
    id BIGSERIAL PRIMARY KEY,
    beach_id UUID NOT NULL REFERENCES beach (id) ON DELETE CASCADE,
    from_at BIGINT NOT NULL,             -- the gap it covered (ms)
    to_at BIGINT NOT NULL,
    tides INTEGER NOT NULL,              -- high tides in the gap
    sand_moved REAL NOT NULL,            -- m3
    lost INTEGER NOT NULL DEFAULT 0,     -- owned things the sea took (back in the bag)
    brought INTEGER NOT NULL DEFAULT 0,  -- strays it washed up
    checkpoint UUID REFERENCES checkpoints (id) ON DELETE SET NULL,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX beach_events_beach ON beach_events (beach_id, created_at);

  ALTER TABLE checkpoints DROP CONSTRAINT checkpoints_kind_check;
  ALTER TABLE checkpoints ADD CONSTRAINT checkpoints_kind_check CHECK (kind IN ('named', 'auto', 'tide'));
  CREATE UNIQUE INDEX checkpoints_one_tide ON checkpoints (from_beach) WHERE kind = 'tide';
  `,

  // 27: the beach snack that's out on the sand (one per beach). Picking it
  // back up (by hand or with the vacuum) returns it to the bag and undoes
  // what tossing it did: the wild-bond count, or the pet's feed.
  `
  CREATE TABLE beach_snacks (
    beach_id UUID PRIMARY KEY REFERENCES beach (id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    inventory_id BIGINT,               -- the bag row the snack came from
    tossed_at BIGINT NOT NULL,
    wild_species TEXT,                 -- counted toward befriending (no pet)
    pet_prev_fed_at BIGINT             -- the pet's feed before this one (pet fed)
  );
  `,

  // 28: "not for sale" is its own choice on an approved creator item, so a
  // price of 0 can mean free. Until now a blank or 0 price both meant
  // "out of the shop"; those keep that meaning here.
  `
  ALTER TABLE item_submissions ADD COLUMN for_sale BOOLEAN NOT NULL DEFAULT true;
  UPDATE item_submissions SET for_sale = false WHERE approved_price_cents IS NULL OR approved_price_cents = 0;
  `,

  // 29: remember a checkpoint's source even after the beach reference is cleared.
  `
  ALTER TABLE checkpoints ADD COLUMN origin_beach_id UUID;
  UPDATE checkpoints SET origin_beach_id = from_beach WHERE from_beach IS NOT NULL;
  `,
  // 30: copying a beach on the shore onto one of your own (docs/COPY_BEACH.md).
  // A copy remembers where it came from; beach_copies counts each person
  // once per source ("copied N times") and is the key for the owner's one
  // inbox row per copier. A copy kept as a checkpoint has source 'copy'.
  `
  ALTER TABLE beach ADD COLUMN copied_from UUID REFERENCES beach (id) ON DELETE SET NULL;
  ALTER TABLE beach ADD COLUMN copied_from_code TEXT;
  ALTER TABLE beach ADD COLUMN copied_version INTEGER;
  CREATE TABLE beach_copies (
    source_beach UUID NOT NULL REFERENCES beach (id) ON DELETE CASCADE,
    copier UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    first_at BIGINT NOT NULL,
    PRIMARY KEY (source_beach, copier)
  );
  ALTER TABLE checkpoints DROP CONSTRAINT checkpoints_source_check;
  ALTER TABLE checkpoints ADD CONSTRAINT checkpoints_source_check CHECK (source IN ('beach', 'import', 'copy'));
  ALTER TABLE inbox DROP CONSTRAINT inbox_kind_check;
  ALTER TABLE inbox ADD CONSTRAINT inbox_kind_check CHECK (kind IN ('visit', 'gift', 'neighbor_request', 'neighbor_linked', 'star', 'rating', 'invite_joined', 'invite_settled', 'system', 'copied'));
  `,
  // 31: beech bucks and trade-ins (docs/BEECH_BUCKS.md). The balance stays in
  // users.credit_cents at 10 cents a beech buck, always a whole number of
  // bucks: balances round up to the next buck, debt down. Each bag row can
  // carry its trade-in value per unit (unit_cents; NULL = its list value).
  // creator_credit_debt_cents is now the debt of any clawback (a refunded
  // pack whose bucks were spent), not only creator royalties.
  `
  UPDATE users SET credit_cents = ((credit_cents + 9) / 10) * 10 WHERE credit_cents % 10 <> 0;
  UPDATE users SET creator_credit_debt_cents = (creator_credit_debt_cents / 10) * 10 WHERE creator_credit_debt_cents % 10 <> 0;
  ALTER TABLE inventory ADD COLUMN unit_cents INTEGER CHECK (unit_cents IS NULL OR unit_cents >= 0);
  CREATE TABLE trade_ins (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    inventory_id BIGINT REFERENCES inventory (id) ON DELETE SET NULL,
    item_id TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    value_cents INTEGER NOT NULL CHECK (value_cents >= 0),
    created_at BIGINT NOT NULL
  );
  CREATE INDEX trade_ins_user ON trade_ins (user_id, created_at DESC);
  CREATE INDEX trade_ins_inventory ON trade_ins (inventory_id);
  ALTER TABLE credit_ledger DROP CONSTRAINT credit_ledger_kind_check;
  ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_kind_check
    CHECK (kind IN ('gift_card', 'spend', 'creator_royalty', 'creator_royalty_refund', 'pack', 'pack_refund', 'trade_in', 'trade_in_refund'));
  `,

  // 32: the creator royalty a bag row's unit earned, carried with it when
  // it's gifted, so trading the gift in takes the right royalty back
  // (PR #118 review). NULL: the row's own ('credit:<id>', or 'store:<purchase>').
  `
  ALTER TABLE inventory ADD COLUMN royalty_ref TEXT;
  `,

  // 33: push notifications (docs/INBOX_NOTIFICATIONS.md, "Push"; the model
  // is specs/tla/Push.tla). push_subscriptions: one per device, tied to the
  // session that made it, so signing out (or the session expiring) takes it
  // with it. push_state: one row per player, the push lock (the sender holds
  // it FOR UPDATE when claiming and again when sending) and the time of
  // the last push claim. notify_prefs: which kinds may be pushed (all on
  // without a row). inbox.pushed_at: the row has been through a push claim (sent,
  // folded into one, or skipped); rows from before push are marked done.
  `
  CREATE TABLE push_subscriptions (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    session_hash TEXT NOT NULL REFERENCES sessions (token_hash) ON DELETE CASCADE,
    platform TEXT NOT NULL CHECK (platform IN ('web', 'ios', 'android')),
    endpoint TEXT NOT NULL UNIQUE,      -- web: the push service URL; ios/android: the device token
    p256dh TEXT,                        -- web only: the browser's key and auth secret
    auth TEXT,
    tz TEXT NOT NULL DEFAULT 'UTC',     -- the device's time zone, for quiet hours
    created_at BIGINT NOT NULL
  );
  CREATE INDEX push_subscriptions_user ON push_subscriptions (user_id);
  CREATE INDEX push_subscriptions_session ON push_subscriptions (session_hash);

  CREATE TABLE push_state (
    user_id UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    last_push_at BIGINT NOT NULL DEFAULT 0
  );

  CREATE TABLE notify_prefs (
    user_id UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    gifts BOOLEAN NOT NULL DEFAULT true,
    neighbors BOOLEAN NOT NULL DEFAULT true,
    invites BOOLEAN NOT NULL DEFAULT true
  );

  ALTER TABLE inbox ADD COLUMN pushed_at BIGINT;
  UPDATE inbox SET pushed_at = created_at;
  CREATE INDEX inbox_unpushed ON inbox (user_id)
    WHERE pushed_at IS NULL AND kind IN ('visit', 'gift', 'neighbor_request', 'neighbor_linked', 'invite_settled');
  `,

  // 34: piers (docs/PIERS.md, specs/tla/Piers.tla). One row per placed pier,
  // at most one per beach. The pier itself is a bag item ('pier'); a row
  // counts as one placed, so the bag shows owned minus these. Whether it
  // shows is derived from the beach's links, never stored. Deleting the
  // beach deletes the row, which puts the pier back in the bag.
  `
  CREATE TABLE beach_piers (
    beach_id UUID PRIMARY KEY REFERENCES beach (id) ON DELETE CASCADE,
    owner_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    placed_at BIGINT NOT NULL
  );
  CREATE INDEX beach_piers_owner ON beach_piers (owner_id);
  `,

  // 35: pets as things you own and move (docs/PETS.md; specs/tla/Pets.tla).
  // beach_pets.home_x/z: the pet's spot on its beach (NULL: the default).
  // pet_bag: pets put away in their owner's bag. hunger_ms is how long since
  // the pet was fed when it was put away, so it isn't hungrier when placed.
  `
  ALTER TABLE beach_pets ADD COLUMN home_x REAL;
  ALTER TABLE beach_pets ADD COLUMN home_z REAL;

  CREATE TABLE pet_bag (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    species TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    variant SMALLINT NOT NULL DEFAULT 0,
    source TEXT NOT NULL CHECK (source IN ('befriended', 'shop')),
    fed_count INTEGER NOT NULL DEFAULT 0,
    hunger_ms BIGINT NOT NULL DEFAULT 0 CHECK (hunger_ms >= 0),
    created_at BIGINT NOT NULL
  );
  CREATE INDEX pet_bag_user ON pet_bag (user_id);
  `,

  // 36: away events in the inbox (docs/INBOX_NOTIFICATIONS.md): the sea's
  // catch-up ('tide', one row per beach per UTC day) and a visitor feeding
  // a pet ('pet_fed') write inbox rows instead of a card when the owner
  // next opens the beach. Both push under a new 'beach' notify pref (on
  // by default); the unpushed index gains the two kinds.
  `
  ALTER TABLE inbox DROP CONSTRAINT inbox_kind_check;
  ALTER TABLE inbox ADD CONSTRAINT inbox_kind_check CHECK (kind IN ('visit', 'gift', 'neighbor_request', 'neighbor_linked', 'star', 'rating', 'invite_joined', 'invite_settled', 'system', 'copied', 'tide', 'pet_fed'));
  ALTER TABLE notify_prefs ADD COLUMN beach BOOLEAN NOT NULL DEFAULT true;
  DROP INDEX inbox_unpushed;
  CREATE INDEX inbox_unpushed ON inbox (user_id)
    WHERE pushed_at IS NULL AND kind IN ('visit', 'gift', 'neighbor_request', 'neighbor_linked', 'invite_settled', 'tide', 'pet_fed');
  `,

  // 37: invite bonuses in beech bucks (docs/INVITES_GUIDE.md, specs/tla/Invites.tla).
  // A claim gives the friend and the inviter INVITE_BONUS bucks each, in the
  // claim's own transaction; the referral's reward_rank (unique per inviter)
  // keeps the inviter's bonuses to the cap. bonus_bucks NULL: a referral from
  // before, still on the old item ladder (settle()).
  `
  ALTER TABLE credit_ledger DROP CONSTRAINT credit_ledger_kind_check;
  ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_kind_check
    CHECK (kind IN ('gift_card', 'spend', 'creator_royalty', 'creator_royalty_refund', 'pack', 'pack_refund', 'trade_in', 'trade_in_refund', 'invite_bonus'));
  ALTER TABLE referrals ADD COLUMN bonus_bucks INTEGER;
  `,

  // 38: inland beach sections (docs/INLAND_SECTIONS.md, specs/tla/InlandSections.tla).
  // One row per placed section, by row behind the beach (0 = just behind the
  // sand). The section itself is a bag item ('section-*'); rows count as
  // placed against what's owned, per type. sections_rev bumps on every
  // layout change, so a write made from an older layout is refused.
  // Deleting the beach deletes its rows: the sections are back in the bag.
  `
  CREATE TABLE beach_sections (
    beach_id UUID NOT NULL REFERENCES beach (id) ON DELETE CASCADE,
    row SMALLINT NOT NULL CHECK (row >= 0 AND row < 4),
    owner_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    item_id TEXT NOT NULL,
    placed_at BIGINT NOT NULL,
    PRIMARY KEY (beach_id, row)
  );
  CREATE INDEX beach_sections_owner ON beach_sections (owner_id);
  ALTER TABLE beach ADD COLUMN sections_rev INTEGER NOT NULL DEFAULT 0;
  `,

  // 39: account merges (docs/STEAM.md, "Merging accounts"). The merge writes
  // the absorbed account's beech-buck credit into the survivor's ledger as
  // 'merge', so the balance can still be explained afterwards.
  `
  ALTER TABLE credit_ledger DROP CONSTRAINT credit_ledger_kind_check;
  ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_kind_check
    CHECK (kind IN ('gift_card', 'spend', 'creator_royalty', 'creator_royalty_refund', 'pack', 'pack_refund', 'trade_in', 'trade_in_refund', 'invite_bonus', 'merge'));
  `,

  // 40: account-loaded promo codes for bb pack bonuses (specs/tla/PromoCodes.tla)
  // and admin ledger corrections/refunds. Players load promo codes onto their
  // account (at most once per account per code); buying a bb pack automatically
  // applies the eligible loaded code that gives the largest bonus bb, leaving
  // the purchase price unchanged. Admin ledger adjustments and bb refunds log
  // under 'admin_adjustment' and 'admin_refund'.
  `
  CREATE TABLE account_promo_codes (
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    code TEXT NOT NULL REFERENCES promo_codes (code) ON DELETE CASCADE,
    loaded_at BIGINT NOT NULL,
    used_at BIGINT,
    purchase_id BIGINT REFERENCES purchases (id) ON DELETE SET NULL,
    bonus_bucks INTEGER NOT NULL DEFAULT 0 CHECK (bonus_bucks >= 0),
    PRIMARY KEY (user_id, code)
  );
  CREATE INDEX account_promo_codes_user ON account_promo_codes (user_id, used_at NULLS FIRST, loaded_at);
  CREATE INDEX account_promo_codes_purchase ON account_promo_codes (purchase_id) WHERE purchase_id IS NOT NULL;

  ALTER TABLE promo_uses ADD COLUMN purchase_id BIGINT REFERENCES purchases (id) ON DELETE SET NULL;
  ALTER TABLE promo_uses ADD COLUMN bonus_bucks INTEGER NOT NULL DEFAULT 0 CHECK (bonus_bucks >= 0);

  ALTER TABLE credit_ledger DROP CONSTRAINT credit_ledger_kind_check;
  ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_kind_check
    CHECK (kind IN (
      'gift_card', 'spend', 'creator_royalty', 'creator_royalty_refund',
      'pack', 'pack_refund', 'trade_in', 'trade_in_refund', 'invite_bonus',
      'merge', 'promo_bonus', 'promo_bonus_refund', 'admin_adjustment', 'admin_refund'
    ));

  -- Promo codes are percent-only now: tighten the kind check created with
  -- the promo_codes table (migration 12). No fixed code exists in
  -- production (the only fixture is percent LAUNCH20), so no existing row
  -- can violate it.
  ALTER TABLE promo_codes DROP CONSTRAINT promo_codes_kind_check;
  ALTER TABLE promo_codes ADD CONSTRAINT promo_codes_kind_check CHECK (kind = 'percent');
  `,

  // 41: Apple token revocation on account delete (App Store guideline
  // 5.1.1(v)). When a player signs in with or attaches Apple and the server
  // has a Sign in with Apple key configured, it exchanges the short-lived
  // authorization code for a refresh token and keeps it on user_identities
  // alongside the token's audience (bundle ID or Services ID) so
  // DELETE /api/account can call Apple's /auth/revoke. Account merges move
  // user_identities rows intact, preserving these columns.
  `
  ALTER TABLE user_identities ADD COLUMN apple_refresh_token TEXT;
  ALTER TABLE user_identities ADD COLUMN apple_client_id TEXT;
  `,

  // 42: suspending a sender's notes (docs/INBOX_NOTIFICATIONS.md, "Reports";
  // specs/tla/NoteSuspension.tla): while it's in the future, the visit route
  // refuses anything carrying a note from them. Set and lifted by the admin.
  `
  ALTER TABLE users ADD COLUMN notes_suspended_until BIGINT;
  `,

  // 43: promo codes give bonus beech bucks, never a discount (Mark,
  // 2026-11-27; docs/GIFT_CARDS_PROMOS.md, specs/tla/PromoBucks.tla). Replaces
  // the account-loaded promo table from migration 40 with a 'bucks' code
  // (redeemed on its own or with a pack bought on the web) and a 'percent'
  // code (bonus on top of a pack bought on the web). Each player uses a code
  // once: checked under the code's row lock (not a unique index, so merging
  // two accounts that both used a code still works).
  `
  DROP TABLE IF EXISTS account_promo_codes;
  ALTER TABLE promo_codes DROP CONSTRAINT promo_codes_kind_check;
  UPDATE promo_codes SET kind = 'bucks', value = GREATEST(1, ROUND(value / 10.0)) WHERE kind = 'fixed';
  ALTER TABLE promo_codes ADD CONSTRAINT promo_codes_kind_check CHECK (kind IN ('bucks', 'percent'));
  UPDATE promo_codes SET applies_to = NULL WHERE applies_to IS NOT NULL AND applies_to NOT LIKE 'bucks_%';
  ALTER TABLE promo_uses ALTER COLUMN product_id DROP NOT NULL;
  ALTER TABLE promo_uses ALTER COLUMN discount_cents SET DEFAULT 0;
  ALTER TABLE promo_uses ADD COLUMN IF NOT EXISTS bonus_cents INTEGER CHECK (bonus_cents IS NULL OR bonus_cents >= 0);
  ALTER TABLE promo_uses ADD COLUMN IF NOT EXISTS purchase_id BIGINT REFERENCES purchases (id) ON DELETE SET NULL;
  CREATE INDEX IF NOT EXISTS promo_uses_user ON promo_uses (code, user_id) WHERE bonus_cents IS NOT NULL;
  ALTER TABLE web_orders ADD COLUMN IF NOT EXISTS promo_code TEXT;
  `,

  // 44: the admin's system messages (docs/INBOX_NOTIFICATIONS.md, "system";
  // specs/tla/SystemMessages.tla): one row in everyone's inbox, at most one
  // a UTC day (the unique day decides, in the same statement as the rows),
  // a retried request never sends twice (its unique request id), and a
  // "news" switch for pushing them.
  `
  CREATE TABLE system_messages (
    id BIGSERIAL PRIMARY KEY,
    day TEXT NOT NULL UNIQUE,
    request_id UUID NOT NULL UNIQUE,
    text TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 140),
    created_by TEXT NOT NULL,
    created_at BIGINT NOT NULL
  );
  ALTER TABLE notify_prefs ADD COLUMN news BOOLEAN NOT NULL DEFAULT true;
  DROP INDEX inbox_unpushed;
  CREATE INDEX inbox_unpushed ON inbox (user_id)
    WHERE pushed_at IS NULL AND kind IN ('visit', 'gift', 'neighbor_request', 'neighbor_linked', 'invite_settled', 'tide', 'pet_fed', 'system');
  `,

  // 45: the merch store (docs/MERCH_STORE.md, specs/tla/MerchOrders.tla).
  // One row per checkout; Stripe says when it's paid (or expired, or
  // refunded), and the submit worker claims a paid order (claim + claimed_at)
  // to send it to Printful. A "your beach" line keeps the beach as it was at
  // checkout (design + its look), so later building never changes the print;
  // print_key names its print file for Printful to fetch.
  `
  CREATE TABLE merch_orders (
    id UUID PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('open', 'expired', 'paid', 'sending', 'sent', 'shipped', 'canceled', 'refunded')),
    user_id UUID REFERENCES users (id) ON DELETE SET NULL,
    stripe_session TEXT NOT NULL UNIQUE,
    payment_intent TEXT UNIQUE,
    subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents > 0),
    shipping_cents INTEGER NOT NULL CHECK (shipping_cents >= 0),
    total_cents INTEGER,
    tax_cents INTEGER,
    email TEXT,
    recipient JSONB,
    claim UUID,
    claimed_at BIGINT,
    printful_id BIGINT,
    tracking JSONB,
    created_at BIGINT NOT NULL,
    paid_at BIGINT,
    sent_at BIGINT,
    confirmed_at BIGINT,
    shipped_at BIGINT,
    refunded_at BIGINT
  );
  CREATE INDEX merch_orders_work ON merch_orders (status) WHERE status IN ('paid', 'sending', 'sent');
  CREATE INDEX merch_orders_user ON merch_orders (user_id);
  CREATE TABLE merch_lines (
    id BIGSERIAL PRIMARY KEY,
    order_id UUID NOT NULL REFERENCES merch_orders (id) ON DELETE CASCADE,
    product TEXT NOT NULL,
    label TEXT NOT NULL,
    choice JSONB NOT NULL,
    parts JSONB,
    quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 10),
    unit_cents INTEGER NOT NULL CHECK (unit_cents > 0),
    beach_id UUID REFERENCES beach (id) ON DELETE SET NULL,
    beach_name TEXT,
    design BYTEA,
    design_location TEXT,
    design_pier BOOLEAN,
    design_sections TEXT,
    print_key TEXT UNIQUE
  );
  CREATE INDEX merch_lines_order ON merch_lines (order_id);
  `,
  // 46: Stripe web checkout (docs/STRIPE_PAYMENTS.md) — the backup to
  // Xsolla. Stripe payments are purchases with store 'stripe', granted and
  // revoked through the same plumbing. (Numbered 46, not 45, because main's
  // 45 is the merch store, which landed while this branch was open.)
  `
  ALTER TABLE purchases DROP CONSTRAINT purchases_store_check;
  ALTER TABLE purchases ADD CONSTRAINT purchases_store_check CHECK (store IN ('apple', 'google', 'dev', 'xsolla', 'steam', 'stripe'));
  `,
  // 47: each pull gets its own id (specs/tla/Claw.tla). The key was
  // (user_id, pool, created_at), so two goes by one player on one machine in
  // the same millisecond (a free ball and a paid one from two devices)
  // collided: the second failed with a 500, and a unique prize claimed for it
  // was left owned by nobody's bag. An account merge could collide the same way.
  `
  ALTER TABLE pulls DROP CONSTRAINT pulls_pkey;
  ALTER TABLE pulls ADD COLUMN id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY;
  CREATE INDEX pulls_user_pool ON pulls (user_id, pool, created_at);
  `,
  // 48: refunds the stores told us about (specs/tla/ShopOrders.tla). A refund
  // notification can come for a purchase the app hasn't posted yet (checked
  // with the store just before the refund, recorded just after): kept here,
  // so recording it then refuses instead of granting a refunded purchase.
  `
  CREATE TABLE store_refunds (
    store TEXT NOT NULL,
    transaction_id TEXT NOT NULL,
    refunded_at BIGINT NOT NULL,
    PRIMARY KEY (store, transaction_id)
  );
  `,
  // 49: player-chosen screen names. When true, subsequent sign-ins from
  // Google/Apple/Steam keep the chosen name instead of overwriting it with
  // the provider's name.
  `
  ALTER TABLE users ADD COLUMN name_chosen BOOLEAN NOT NULL DEFAULT false;
  `,
  // 50: Pet Builder appearance (docs/PET_BUILDER.md). A new nullable TEXT
  // column on both pet tables, holding versioned JSON, e.g.
  // {"v":1,"body":"tall-dome","face":"classic-round","detail":"curled-tuck","palette":"coral"}.
  // NOT the `variant` column: that is SMALLINT NOT NULL DEFAULT 0 in both
  // tables (see migrations 35) and already means something else. NULL (the
  // default for every existing pet) = the Classic preset for that species.
  `
  ALTER TABLE beach_pets ADD COLUMN appearance TEXT;
  ALTER TABLE pet_bag ADD COLUMN appearance TEXT;
  `,

  // 51: one live row per unique item in inventory (BACKLOG "Unique items").
  // unique_items already names the one owner; this is the backstop in the
  // table itself, so no grant path can ever put a second live copy in two
  // bags. The quantity > 0 keeps gifting working: a gift leaves the giver's
  // row at 0 while the recipient's row is the live one. The list is the
  // unique-rarity items today — a new unique item needs its id added to the
  // list in a new migration.
  `
  -- two holders from before the claim (migration 16): the earliest find
  -- keeps it, the later rows go (their owners never owned it in
  -- unique_items); a folded row (an account merge summed two live copies)
  -- is one copy again
  DELETE FROM inventory i
   WHERE i.item_id IN ('nautilus') AND i.quantity > 0
     AND EXISTS (
       SELECT 1 FROM inventory j
        WHERE j.item_id = i.item_id AND j.quantity > 0
          AND (j.acquired_at, j.id) < (i.acquired_at, i.id)
     );
  UPDATE inventory SET quantity = 1 WHERE item_id IN ('nautilus') AND quantity > 1;
  CREATE UNIQUE INDEX inventory_one_unique ON inventory (item_id)
    WHERE item_id IN ('nautilus') AND quantity > 0;
  `,
  // 52: One saving device per beach (docs/LIVE_SIM.md, "Live beaches, next").
  // The save lease: which instance (a random per-tab id the app makes at
  // start) may save this beach's sand, and when that right lapses. One row
  // per beach; a beach with no row has no lease, and a save from a device
  // that sends a holder takes it (see liveBeach.ts). The owner's /here
  // heartbeat renews it; the app gives it up when it leaves the beach.
  // Old apps send no holder and never touch this table: their saves still
  // go through the edit token (server/src/app.ts, saveBeach).
  `
  CREATE TABLE sim_lease (
    beach_id UUID PRIMARY KEY REFERENCES beach(id) ON DELETE CASCADE,
    holder TEXT NOT NULL,
    expires_at BIGINT NOT NULL
  );
  `,
  // 53: Named sandcastle designs on the server (specs/tla/Sandcastles.tla).
  // One row per name per player: saving a name already kept overwrites it
  // (last write wins), so the name is the key, not the id. The design is
  // versioned JSON, validated by the server (server/src/castleDesigns.ts).
  `
  CREATE TABLE castle_designs (
    id UUID PRIMARY KEY,
    owner_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    design TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    UNIQUE (owner_id, name)
  );
  CREATE INDEX castle_designs_owner ON castle_designs (owner_id, updated_at DESC);
  `,
  // 54: digging finds by the metre (docs/DIGGING_FINDS.md). The chance roll,
  // the 30 s cooldown and the 3-a-day cap are gone: each qualifying stroke
  // banks the metres it dug in dig_state.meter_m, and every
  // DIG_METER_PER_FIND_M metres grants one find. The meter carries across
  // days (it is progress, not a daily allowance); day/finds still count
  // finds today for the pane. last_roll_at went with the cooldown.
  // last_bank_at is the wall-clock throttle: a bank is capped by the real
  // seconds since the last bank × the held dig rate, so a scripted client
  // firing requests as fast as it likes banks almost nothing. It is NULL
  // for rows predating this column (the bank treats that as "no anchor
  // yet" and banks the stroke in full); every bank after that stamps it.
  `
  ALTER TABLE dig_state ADD COLUMN meter_m DOUBLE PRECISION NOT NULL DEFAULT 0;
  ALTER TABLE dig_state ADD COLUMN last_bank_at BIGINT;
  ALTER TABLE dig_state DROP COLUMN last_roll_at;
  `,
  // 55: queue-shaped partial indexes for the per-minute merch tick. The
  // existing merch_orders_work (status) partial index cannot serve the
  // tick's claimed_at/sent_at/paid_at predicates, so each tick query
  // seq-scanned merch_orders. One partial index per queue: predicate =
  // queue membership, key = the tick's range/order column, so an idle tick
  // reads only rows in that queue. merch_orders_work is kept for now,
  // but no status-only lookup remains in the codebase — every merch query
  // is PK-, payment-intent-, or queue-shaped — so it is likely dead
  // weight; dropping it is
  // a separate, separately verified decision, not part of this migration.
  `
  CREATE INDEX merch_orders_sending ON merch_orders (claimed_at) WHERE status = 'sending';
  CREATE INDEX merch_orders_unconfirmed ON merch_orders (sent_at) WHERE status = 'sent' AND confirmed_at IS NULL;
  CREATE INDEX merch_orders_paid_queue ON merch_orders (paid_at) WHERE status = 'paid';
  `,
  // 56: inventory lots (docs/FIRESTORE_MIGRATION.md §3.4, #330). Grant rows
  // identical in every provenance field (user, item, source, expiry,
  // purchase, unit value, royalty ref) fold into one lot row, so trade-in
  // writes scale with lots, not units. Only rows that provably carry no
  // royalty fold: pull/reward/event grants and non-creator credit-shop rows
  // (royalty_ref NULL). Creator credit rows first get their implicit
  // 'credit:<id>' royalty ref stamped explicitly, which excludes them.
  // Gift rows (explicit royalty ref), store-purchase rows (purchase_id set;
  // refund expiry/clawback key off it), unique items, and shop rows with
  // neither purchase nor unit value never fold. The survivor keeps the
  // earliest acquired_at; trade_ins/beach_snacks references repoint to it
  // before the folded rows go, so refund clawback joins stay exact.
  `
  UPDATE inventory i SET royalty_ref = 'credit:' || i.id
   WHERE i.royalty_ref IS NULL AND i.purchase_id IS NULL
     AND EXISTS (SELECT 1 FROM creator_royalties cr WHERE cr.purchase_ref = 'credit:' || i.id);
  WITH lots AS (
    SELECT id, user_id, item_id, source, expires_at, purchase_id, unit_cents, royalty_ref,
           quantity, acquired_at,
           FIRST_VALUE(id) OVER w AS survivor_id,
           SUM(quantity) OVER (PARTITION BY user_id, item_id, source,
             COALESCE(expires_at, -1), COALESCE(purchase_id, -1),
             COALESCE(unit_cents, -1), COALESCE(royalty_ref, '')) AS total
      FROM inventory
     WHERE item_id <> 'nautilus' AND royalty_ref IS NULL
       AND (source IN ('pull', 'reward', 'event')
            OR (source = 'shop' AND purchase_id IS NULL AND unit_cents IS NOT NULL))
    WINDOW w AS (PARTITION BY user_id, item_id, source,
             COALESCE(expires_at, -1), COALESCE(purchase_id, -1),
             COALESCE(unit_cents, -1), COALESCE(royalty_ref, '')
             ORDER BY acquired_at ASC, id ASC)
  ), folded AS (
    SELECT id, survivor_id FROM lots WHERE id <> survivor_id
  ), repointed AS (
    UPDATE trade_ins t SET inventory_id = f.survivor_id
      FROM folded f WHERE t.inventory_id = f.id RETURNING t.id
  ), snacks AS (
    UPDATE beach_snacks b SET inventory_id = f.survivor_id
      FROM folded f WHERE b.inventory_id = f.id RETURNING b.beach_id
  ), summed AS (
    UPDATE inventory i SET quantity = l.total
      FROM (SELECT DISTINCT survivor_id, total FROM lots) l
     WHERE i.id = l.survivor_id AND i.quantity <> l.total RETURNING i.id
  )
  DELETE FROM inventory i USING folded f WHERE i.id = f.id;
  CREATE UNIQUE INDEX inventory_lot ON inventory
    (user_id, item_id, source, (COALESCE(expires_at, -1)), (COALESCE(purchase_id, -1)),
     (COALESCE(unit_cents, -1)), (COALESCE(royalty_ref, '')))
    WHERE item_id <> 'nautilus' AND royalty_ref IS NULL
      AND (source IN ('pull', 'reward', 'event')
           OR (source = 'shop' AND purchase_id IS NULL AND unit_cents IS NOT NULL));
  `,
  // 57: royalty aggregation (docs/FIRESTORE_MIGRATION.md §3.4, #330). A
  // credit-shop purchase writes ONE creator_royalties row per (creator,
  // submission, purchase) with units + the exact sum of per-unit royalties,
  // instead of one row per unit; inventory units share its
  // 'credit-agg:<uuid>' royalty_ref, grouped by unit value. Reversal is
  // component-keyed: reversed_units/reversed_cents advance per unit traded
  // in (each unit's royalty is a deterministic function of its stamped
  // unit_cents), refunded_at stamps when the last component reverses.
  // Store royalties stay one unit per purchase; both unique keys
  // (purchase_ref, store_purchase_id) are untouched. Historical per-unit
  // rows are NOT folded: same buyer/submission/created_at does not prove
  // same purchase, so backfill would be lossy — they read as units=1 and
  // reverse in full exactly as before (dual-read, new shape forward).
  // Refunded rows backfill reversed_* to full, which is lossless.
  `
  ALTER TABLE creator_royalties
    ADD COLUMN units INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN reversed_units INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN reversed_cents INTEGER NOT NULL DEFAULT 0,
    ADD CONSTRAINT creator_royalties_units_check CHECK (
      units > 0 AND reversed_units >= 0 AND reversed_units <= units
      AND reversed_cents >= 0 AND reversed_cents <= credit_cents);
  UPDATE creator_royalties
     SET reversed_units = units, reversed_cents = credit_cents
   WHERE refunded_at IS NOT NULL;
  `,

  // 58: push claim tokens (docs/FIRESTORE_MIGRATION.md §5.3, #330;
  // specs/tla/EffectOutbox.tla loss policy). The sender no longer holds
  // locks across the provider call: a claim row is committed first
  // (push_claims + push_state.claim_id/claimed_at), eligibility is
  // rechecked immediately before dispatch, the send happens outside any
  // transaction, and completion rechecks claim currency. A subscription's
  // generation bumps on every rebind (subscribe upsert), so a stale 410
  // from an old claim can only delete the exact generation it dispatched
  // to, never a rebound endpoint. Claim states: claimed -> dispatching ->
  // done | lost (ambiguous/crashed: outcome unknown, never resubmitted)
  // | abandoned (recheck found nothing eligible).
  `
  ALTER TABLE push_subscriptions ADD COLUMN generation BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE push_state ADD COLUMN claim_id TEXT;
  ALTER TABLE push_state ADD COLUMN claimed_at BIGINT;
  CREATE TABLE push_claims (
    id TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    claimed_at BIGINT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('claimed', 'dispatching', 'done', 'lost', 'abandoned')),
    inbox_ids BIGINT[] NOT NULL DEFAULT '{}',
    targets JSONB NOT NULL DEFAULT '[]'::jsonb,
    dispatch_started_at BIGINT,
    completed_at BIGINT,
    submitted INTEGER NOT NULL DEFAULT 0,
    gone INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    unknown INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX push_claims_user ON push_claims (user_id, claimed_at DESC);
  `,

  // 59: command receipts (docs/FIRESTORE_MIGRATION.md §3.1, #330 Stage 3
  // wave 3). A client requestId for gift/trade-in/credit-shop buy is bound
  // to actor + operation + full payload digest, with the result stored in
  // the same transaction: replay returns the first receipt, a different
  // payload under the same id is a conflict. The truncated basket label
  // in credit_shop_orders.product_id is not the binding. Firestore shape:
  // users/{id}/receipts/{sha256(requestId)} (already the money.credit
  // receipt shape). Retention: indefinite, like credit_shop_orders —
  // pruning a receipt reopens its replay window, so any future prune
  // needs a horizon past every client's retry lifetime (docs/
  // BEECH_BUCKS.md), not a size-based sweep.
  `
  CREATE TABLE command_receipts (
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    request_id UUID NOT NULL,
    op TEXT NOT NULL,
    payload_digest TEXT NOT NULL,
    result JSONB,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (user_id, request_id)
  );
  `,

  // 60: refund obligations (docs/FIRESTORE_MIGRATION.md §5.2, #330 wave
  // 5). One marker per clawback component — pack, trade-in per
  // beneficiary, promo bonus — keyed (store, transaction, beneficiary,
  // component, source), inserted in the same transaction as the
  // clawback it guards. A duplicate refund delivery inserts nothing and
  // claws nothing; pack + promo owed to the same buyer are separate
  // rows, so neither suppresses the other. No FK on beneficiary_id:
  // markers are money history and must survive account deletion/merge
  // (obligations follow the buyer through merge, §5.2). Firestore shape:
  // refundObligations/{store}_{hash(txn)}_{beneficiary}_{component}_
  // {hash(source)} (registry.ts).
  `
  CREATE TABLE refund_obligations (
    store TEXT NOT NULL,
    transaction_id TEXT NOT NULL,
    beneficiary_id UUID NOT NULL,
    component TEXT NOT NULL CHECK (component IN ('pack', 'trade_in', 'promo_bonus')),
    source_ref TEXT NOT NULL,
    cents BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (store, transaction_id, beneficiary_id, component, source_ref)
  );
  `,

  // 61: account merge saga hardening (docs/FIRESTORE_MIGRATION.md §5.1,
  // #330). account_merges is the merge job/progress record: id is the
  // link-code hash (deterministic, so a retry finds its job), state
  // planned/frozen/done/blocked/failed-retryable, step is the saga
  // cursor. No FKs on survivor/absorbed: the record must survive the
  // absorbed row's deletion (like refund_obligations). On Postgres the
  // merge still runs in one transaction, so the row commits as 'done'
  // and a crash rolls freeze + code consumption back for a same-code
  // retry; the intermediate states are the Firestore saga's.
  // users.merge_state is the freeze fence incoming gift/rating/webhook
  // writes check; users/sessions.session_generation invalidates the
  // absorbed account's sessions at freeze without deleting them in
  // the freeze step (Firestore shape already carries it).
  `
  CREATE TABLE account_merges (
    id TEXT PRIMARY KEY,
    survivor_id UUID NOT NULL,
    absorbed_id UUID NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('planned', 'frozen', 'done', 'blocked', 'failed-retryable')),
    step TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    completed_at BIGINT
  );
  ALTER TABLE users ADD COLUMN merge_state TEXT CHECK (merge_state IN ('frozen'));
  ALTER TABLE users ADD COLUMN session_generation BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN session_generation BIGINT NOT NULL DEFAULT 0;
  `,
  // 62: shadow command stream (docs/FIRESTORE_MIGRATION.md §7.1,
  // ShadowReplay TLA, #330). DARK: SHADOW_STREAM defaults off and no
  // serving path records yet. shadow_stream is the singleton
  // transactional counter locked first by every participating command
  // (commit-order sequence assignment; a sequence alone would let a
  // stalled tx reserve 41 while 42 commits and a watermark skip it).
  // boundary_seq/paused implement the snapshot boundary writer
  // pause+drain. shadow_commands is the journal recorded inside the
  // primary transaction (canonical redacted inputs + result/effect/
  // post-state digests); no FKs — journal rows are history and must
  // survive account deletion/merge like refund_obligations.
  `
  CREATE TABLE shadow_stream (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_seq BIGINT NOT NULL DEFAULT 0,
    boundary_seq BIGINT,
    paused BOOLEAN NOT NULL DEFAULT false
  );
  INSERT INTO shadow_stream (id) VALUES (1);
  CREATE TABLE shadow_commands (
    seq BIGINT PRIMARY KEY,
    command TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version >= 1),
    ctx JSONB NOT NULL,
    args JSONB NOT NULL,
    result_digest TEXT NOT NULL,
    effect_digest TEXT NOT NULL,
    post_state_digest TEXT,
    created_at BIGINT NOT NULL
  );
  `,
  // 63: deletion & system-message sagas (docs/FIRESTORE_MIGRATION.md
  // §5.4, #330). deletion_jobs is the delete job/progress record for
  // accounts.deleteAccount and admin.deleteBeach: id is deterministic
  // ('user:{id}' / 'beach:{id}', so a retry finds its job), state
  // tombstoned/draining/done/failed-retryable, step is the saga
  // cursor, detail carries the pre-tombstone on_shore beach ids so a
  // failed drain can restore visibility. No FKs: the record must
  // survive the target row's cascade deletion (like account_merges).
  // users/beach.deletion_state is the tombstone fence: set in the
  // tombstone transaction (with beaches hidden off-shore and the
  // session generation bumped for accounts) before the cascade
  // drain, so privacy fails closed while deletion is in flight;
  // incoming gift/rating writes check it beside merge_state.
  // system_messages gains the fan-out job columns: acceptance is
  // exactly-once on (day, request_id) as before, delivery drains in
  // <=499-recipient batches advancing cursor_user_id, recipients
  // counts inserted inbox rows; inbox_system_once makes a resumed
  // batch idempotent per recipient (Firestore: deterministic
  // system_{day} inbox doc id, plan §5.4).
  `
  CREATE TABLE deletion_jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('user', 'beach')),
    target_id UUID NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('tombstoned', 'draining', 'done', 'failed-retryable')),
    step TEXT NOT NULL,
    batches INTEGER NOT NULL DEFAULT 0,
    detail JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    completed_at BIGINT
  );
  ALTER TABLE users ADD COLUMN deletion_state TEXT CHECK (deletion_state IN ('tombstoned'));
  ALTER TABLE beach ADD COLUMN deletion_state TEXT CHECK (deletion_state IN ('tombstoned'));
  ALTER TABLE system_messages ADD COLUMN state TEXT NOT NULL DEFAULT 'done' CHECK (state IN ('accepted', 'draining', 'done'));
  ALTER TABLE system_messages ADD COLUMN cursor_user_id UUID;
  ALTER TABLE system_messages ADD COLUMN recipients INTEGER NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX inbox_system_once ON inbox (user_id, (payload->>'message')) WHERE kind = 'system';
  `,
];

/** Apply migrations up to `upTo` (default: all). Tests use `upTo` to check a migration on older data. */
export async function migrate(db: Db, upTo = MIGRATIONS.length): Promise<number> {
  return db.withLock(7351, async () => {
    await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at BIGINT NOT NULL)`);
    const rows = await db.query<{ v: number | null }>('SELECT MAX(version) AS v FROM schema_migrations');
    const current = Number(rows[0]?.v ?? 0);
    for (let i = current; i < Math.min(upTo, MIGRATIONS.length); i++) {
      await db.exec(`BEGIN; ${MIGRATIONS[i]}; INSERT INTO schema_migrations (version, applied_at) VALUES (${i + 1}, ${Date.now()}); COMMIT;`);
    }
    return MIGRATIONS.length;
  });
}
