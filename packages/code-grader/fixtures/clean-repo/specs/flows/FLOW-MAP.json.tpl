{
  "flows": [
    { "id": "browse", "status": "pass" },
    { "id": "order", "after": ["browse"], "status": "pass" },
    { "id": "export", "after": ["order"], "status": "pass" }
  ]
}
