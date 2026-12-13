ALTER TABLE publications ADD COLUMN credits TEXT NOT NULL DEFAULT '[]';
ALTER TABLE publications ADD COLUMN style TEXT;

UPDATE publications SET credits = (
  SELECT json_group_array(DISTINCT json_array(
    json_extract(value, '$.artistName'), json_extract(value, '$.artistMbid')
  )) FROM json_each(publications.manifest, '$.tracks')
);
