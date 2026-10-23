SELECT id, text FROM documents WHERE search_vector @@ to_tsquery('english', 'police') ORDER BY (id+0) DESC LIMIT 20;
