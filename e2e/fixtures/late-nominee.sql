-- Only for the disposable testnode database. The baked election has already
-- entered voting. Model a NewNominee event for DEV_WALLETS.candidates, who
-- never registered as a contender and can therefore publish during voting.
\set ON_ERROR_STOP on
\set candidate '0x15d34aaf54267db7d7c367839aaf71a00a2c6a65'
-- Ponder’s live-query trigger expects this connection-local table.
CREATE TEMP TABLE live_query_tables (table_name text PRIMARY KEY);
INSERT INTO :"schema".election_candidate
  (id, election_id, candidate_address, is_contender, is_nominee, is_excluded,
   votes_received, added_at_timestamp)
SELECT id || ':' || :'candidate', id, :'candidate', false, true, false,
       0, created_at_timestamp
FROM :"schema".election
WHERE election_index = 0 AND completed_at_timestamp IS NULL
ON CONFLICT (id) DO NOTHING;

-- With ON_ERROR_STOP, \gset fails unless exactly one writable nominee exists.
SELECT c.id AS nominee_id
FROM :"schema".election_candidate c
JOIN :"schema".election e ON e.id = c.election_id
WHERE e.election_index = 0 AND e.completed_at_timestamp IS NULL
  AND c.candidate_address = :'candidate'
  AND c.is_nominee AND NOT c.is_contender AND NOT c.is_excluded
\gset
