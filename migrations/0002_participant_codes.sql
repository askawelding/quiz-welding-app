ALTER TABLE participants ADD COLUMN participant_code TEXT;

WITH prefixes AS (
  SELECT
    id,
    CASE
      WHEN lower(trim(department)) LIKE 'welding%' THEN 'WD'
      ELSE substr(
        upper(replace(replace(replace(trim(department), ' ', ''), '-', ''), '_', '') || 'X'),
        1,
        2
      )
    END AS prefix
  FROM participants
),
ranked AS (
  SELECT
    id,
    prefix,
    ROW_NUMBER() OVER (PARTITION BY prefix ORDER BY id) AS sequence
  FROM prefixes
)
UPDATE participants
SET participant_code = (
  SELECT prefix || printf('%03d', sequence)
  FROM ranked
  WHERE ranked.id = participants.id
);

CREATE UNIQUE INDEX ux_participants_code ON participants(participant_code);
