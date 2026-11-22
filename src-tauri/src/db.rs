//! SQLite 数据访问层：把渲染端的 9 个通用 db 命令落到 rusqlite。
//! 键名 snake↔camel 转换、JSON 字段解析、布尔值 0/1 化与基线保持一致，
//! 使渲染端数据层无需改动。

use rusqlite::{params_from_iter, Connection};
use serde_json::{json, Value};
use std::path::Path;

const INIT_SQL: &str = include_str!("../db/001_init.sql");

/// 校验 SQL 标识符（表名/列名）：只允许字母数字下划线且不以数字开头。
fn check_ident(s: &str) -> Result<(), String> {
    let ok = !s.is_empty()
        && s.chars()
            .next()
            .map(|c| c.is_ascii_alphabetic() || c == '_')
            .unwrap_or(false)
        && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if ok {
        Ok(())
    } else {
        Err(format!("非法标识符: {}", s))
    }
}

pub struct Db(Connection);

impl Db {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let conn = Connection::open(path).map_err(|e| e.to_string())?;
        conn.execute_batch("PRAGMA journal_mode = WAL;").map_err(|e| e.to_string())?;
        conn.execute_batch(INIT_SQL).map_err(|e| e.to_string())?;
        Ok(Self(conn))
    }

    /// 值 → SQLite 参数：对象/数组 JSON 序列化，布尔 0/1，null 原样。
    fn to_sql(value: &Value) -> rusqlite::types::Value {
        match value {
            Value::Null => rusqlite::types::Value::Null,
            Value::Bool(b) => rusqlite::types::Value::Integer(if *b { 1 } else { 0 }),
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    rusqlite::types::Value::Integer(i)
                } else {
                    rusqlite::types::Value::Real(n.as_f64().unwrap_or(0.0))
                }
            }
            Value::String(s) => rusqlite::types::Value::Text(s.clone()),
            Value::Array(_) | Value::Object(_) => rusqlite::types::Value::Text(value.to_string()),
        }
    }

    fn to_snake(s: &str) -> String {
        let mut out = String::with_capacity(s.len() + 4);
        for c in s.chars() {
            if c.is_ascii_uppercase() {
                out.push('_');
                out.push(c.to_ascii_lowercase());
            } else {
                out.push(c);
            }
        }
        out
    }

    fn to_camel(s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        let mut upper = false;
        for c in s.chars() {
            if c == '_' {
                upper = true;
            } else if upper {
                out.extend(c.to_uppercase());
                upper = false;
            } else {
                out.push(c);
            }
        }
        out
    }

    /// 行 → JSON 对象：键转驼峰；值若是 `{`/`[` 开头的合法 JSON 则解析为对象。
    fn row_to_json(
        row: &rusqlite::Row<'_>,
        cols: &[String],
    ) -> Result<Value, rusqlite::Error> {
        let mut map = serde_json::Map::with_capacity(cols.len());
        for (i, name) in cols.iter().enumerate() {
            let v: rusqlite::types::Value = row.get(i)?;
            let parsed = match v {
                rusqlite::types::Value::Text(s) => {
                    if s.starts_with('{') || s.starts_with('[') {
                        serde_json::from_str::<Value>(&s).unwrap_or(Value::String(s))
                    } else {
                        Value::String(s)
                    }
                }
                rusqlite::types::Value::Integer(i) => json!(i),
                rusqlite::types::Value::Real(f) => json!(f),
                rusqlite::types::Value::Blob(b) => json!(b),
                rusqlite::types::Value::Null => Value::Null,
            };
            map.insert(Self::to_camel(name), parsed);
        }
        Ok(Value::Object(map))
    }

    fn columns(conn: &Connection, sql: &str) -> Result<Vec<String>, String> {
        let stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        Ok(stmt.column_names().iter().map(|s| s.to_string()).collect())
    }

    /// 构造 `key = ?` 条件子句与参数（键转 snake 并校验标识符、值走 to_sql）。
    fn build_where(
        conditions: &Value,
    ) -> Result<(String, Vec<rusqlite::types::Value>), String> {
        let mut clauses = Vec::new();
        let mut values = Vec::new();
        if let Some(obj) = conditions.as_object() {
            for (k, v) in obj {
                let col = Self::to_snake(k);
                check_ident(&col)?;
                clauses.push(format!("{} = ?", col));
                values.push(Self::to_sql(v));
            }
        }
        Ok((clauses.join(" AND "), values))
    }

    pub fn exec(&self, sql: &str) -> Result<bool, String> {
        self.0.execute_batch(sql).map_err(|e| e.to_string())?;
        Ok(true)
    }

    pub fn query(&self, sql: &str, params: &Value) -> Result<Value, String> {
        let args: Vec<rusqlite::types::Value> = params
            .as_array()
            .map(|a| a.iter().map(Self::to_sql).collect())
            .unwrap_or_default();
        let mut stmt = self.0.prepare(sql).map_err(|e| e.to_string())?;
        let cols = Self::columns(&self.0, sql)?;
        let rows = stmt
            .query_map(params_from_iter(args), |r| Self::row_to_json(r, &cols))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(Value::Array(rows))
    }

    pub fn execute(&self, sql: &str, params: &Value) -> Result<i64, String> {
        let args: Vec<rusqlite::types::Value> = params
            .as_array()
            .map(|a| a.iter().map(Self::to_sql).collect())
            .unwrap_or_default();
        self.0
            .execute(sql, params_from_iter(args))
            .map(|n| n as i64)
            .map_err(|e| e.to_string())
    }

    pub fn find(&self, table: &str, conditions: &Value) -> Result<Value, String> {
        check_ident(table)?;
        let (where_sql, values) = Self::build_where(conditions)?;
        let sql = format!(
            "SELECT * FROM {}{} LIMIT 1",
            table,
            if where_sql.is_empty() {
                String::new()
            } else {
                format!(" WHERE {}", where_sql)
            }
        );
        let mut stmt = self.0.prepare(&sql).map_err(|e| e.to_string())?;
        let cols = Self::columns(&self.0, &sql)?;
        let mut rows = stmt.query_map(params_from_iter(values), |r| Self::row_to_json(r, &cols))
            .map_err(|e| e.to_string())?;
        Ok(rows.next().transpose().map_err(|e| e.to_string())?.unwrap_or(Value::Null))
    }

    pub fn create(&self, table: &str, data: &Value) -> Result<bool, String> {
        check_ident(table)?;
        let obj = data.as_object().ok_or("data 必须是对象")?;
        let mut cols = Vec::with_capacity(obj.len());
        for k in obj.keys() {
            let col = Self::to_snake(k);
            check_ident(&col)?;
            cols.push(col);
        }
        let placeholders = vec!["?"; cols.len()].join(",");
        let sql = format!(
            "INSERT INTO {} ({}) VALUES ({})",
            table,
            cols.join(","),
            placeholders
        );
        let values: Vec<rusqlite::types::Value> = obj.values().map(Self::to_sql).collect();
        let n = self.0.execute(&sql, params_from_iter(values)).map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    pub fn create_many(&self, table: &str, rows: &Value) -> Result<i64, String> {
        check_ident(table)?;
        let arr = rows.as_array().ok_or("rows 必须是数组")?;
        if arr.is_empty() {
            return Ok(0);
        }
        let first = arr[0].as_object().ok_or("row 必须是对象")?;
        let mut cols = Vec::with_capacity(first.len());
        for k in first.keys() {
            let col = Self::to_snake(k);
            check_ident(&col)?;
            cols.push(col);
        }
        let one = format!("({})", vec!["?"; cols.len()].join(","));
        let all = vec![one; arr.len()].join(",");
        let sql = format!("INSERT INTO {} ({}) VALUES {}", table, cols.join(","), all);
        let mut values: Vec<rusqlite::types::Value> = Vec::new();
        for row in arr {
            let obj = row.as_object().ok_or("row 必须是对象")?;
            for c in &cols {
                let camel = Self::to_camel(c);
                values.push(Self::to_sql(obj.get(&camel).unwrap_or(&Value::Null)));
            }
        }
        let n = self.0.execute(&sql, params_from_iter(values)).map_err(|e| e.to_string())?;
        Ok(n as i64)
    }

    pub fn update(&self, table: &str, conditions: &Value, data: &Value) -> Result<bool, String> {
        check_ident(table)?;
        let set_obj = data.as_object().ok_or("data 必须是对象")?;
        if set_obj.is_empty() {
            return Ok(false);
        }
        let mut set_cols = Vec::with_capacity(set_obj.len());
        for k in set_obj.keys() {
            let col = Self::to_snake(k);
            check_ident(&col)?;
            set_cols.push(col);
        }
        let mut set_sql = set_cols.iter().map(|c| format!("{} = ?", c)).collect::<Vec<_>>().join(",");
        let (where_sql, where_values) = Self::build_where(conditions)?;
        if !where_sql.is_empty() {
            set_sql.push_str(" WHERE ");
            set_sql.push_str(&where_sql);
        }
        let sql = format!("UPDATE {} SET {}", table, set_sql);
        let mut values: Vec<rusqlite::types::Value> = set_obj.values().map(Self::to_sql).collect();
        values.extend(where_values);
        let n = self.0.execute(&sql, params_from_iter(values)).map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    pub fn upsert(&self, table: &str, conditions: &Value, data: &Value) -> Result<bool, String> {
        let existing = self.find(table, conditions)?;
        if existing != Value::Null {
            return self.update(table, conditions, data);
        }
        let mut merged = conditions.as_object().cloned().unwrap_or_default();
        if let Some(obj) = data.as_object() {
            for (k, v) in obj {
                merged.insert(k.clone(), v.clone());
            }
        }
        self.create(table, &Value::Object(merged))
    }

    pub fn delete(&self, table: &str, conditions: &Value) -> Result<i64, String> {
        check_ident(table)?;
        let obj = conditions.as_object().ok_or("conditions 必须是对象")?;
        if obj.is_empty() {
            return Ok(0);
        }
        let (where_sql, values) = Self::build_where(conditions)?;
        let sql = format!("DELETE FROM {} WHERE {}", table, where_sql);
        let n = self.0.execute(&sql, params_from_iter(values)).map_err(|e| e.to_string())?;
        Ok(n as i64)
    }
}
