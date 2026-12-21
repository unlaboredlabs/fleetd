CREATE INDEX requests_purchases ON requests (project_key, n DESC)
  WHERE json_valid(data) AND json_extract(data, '$.purchase') IS NOT NULL;
