-- Aggregate diagnostic on a fully authorized local snapshot. No row means
-- unavailable. Only explicit supports edges enter the bounded reverse walk.
WITH RECURSIVE
claims AS MATERIALIZED (
 SELECT id,created_from,status,evidence_refs_json refs FROM swarm_claims LIMIT 5001
),
items AS MATERIALIZED (
 SELECT c.id,j.value ref,j.type kind FROM claims c,json_each(c.refs) j LIMIT 20001
),
edges AS MATERIALIZED (
 SELECT DISTINCT from_ref parent,to_ref child FROM swarm_evidence_edges
 WHERE relation='supports' LIMIT 20001
),
sources AS MATERIALIZED (SELECT DISTINCT id,ref FROM items),
sizes AS (SELECT id,count(*) n,count(DISTINCT ref) unique_n FROM items GROUP BY id),
reused AS (SELECT ref FROM sources GROUP BY ref HAVING count(*)>1),
cross_origin AS (
 SELECT ref FROM sources JOIN claims USING(id)
 GROUP BY ref HAVING count(DISTINCT nullif(trim(created_from),''))>1
),
walk(id,origin,node,depth) AS (
 SELECT id,ref,ref,0 FROM sources
 UNION
 SELECT w.id,w.origin,e.parent,w.depth+1 FROM walk w JOIN edges e ON e.child=w.node
 WHERE w.depth<6 LIMIT 50001
),
overlap AS (
 SELECT id,node FROM walk GROUP BY id,node HAVING count(DISTINCT origin)>1
)
SELECT
 (SELECT count(*) FROM claims) claims,
 (SELECT count(*) FROM claims WHERE json_array_length(refs)=0) without_refs,
 (SELECT count(*) FROM claims WHERE status='supported') supported,
 (SELECT count(*) FROM claims WHERE status='supported' AND json_array_length(refs)=0) supported_without_refs,
 (SELECT count(*) FROM claims WHERE created_from IS NULL OR trim(created_from)='') unknown_origin,
 (SELECT count(DISTINCT id) FROM sources JOIN cross_origin USING(ref)) sharing_across_origins,
 (SELECT count(*) FROM sizes WHERE n>unique_n) duplicate_within,
 (SELECT count(*) FROM sizes WHERE unique_n>1) multi_source,
 (SELECT count(DISTINCT id) FROM sources JOIN reused USING(ref)) sharing_direct_ref,
 (SELECT count(DISTINCT id) FROM walk WHERE depth>0) with_support_edges,
 (SELECT count(DISTINCT id) FROM overlap) shared_upstream,
 (SELECT count(DISTINCT id) FROM walk JOIN edges ON node=child WHERE depth=6) unresolved_depth
WHERE (SELECT count(*) FROM claims)<=5000 AND (SELECT count(*) FROM items)<=20000
 AND (SELECT count(*) FROM edges)<=20000 AND (SELECT count(*) FROM walk)<=50000
 AND NOT EXISTS (SELECT 1 FROM claims WHERE refs IS NULL OR json_type(refs)<>'array')
 AND NOT EXISTS (SELECT 1 FROM items WHERE kind<>'text' OR trim(ref)='' OR ref<>trim(ref))
 AND NOT EXISTS (SELECT 1 FROM edges WHERE parent IS NULL OR child IS NULL OR trim(parent)='' OR trim(child)='');
