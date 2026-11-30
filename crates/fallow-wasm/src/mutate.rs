//! Mutation generation and instrumentation for the test-quality audit.
//!
//! The module reads each requested source through the read-only preopen and returns the mutants
//! and the instrumented text. It writes nothing: the host applies the text inside its own
//! disposable audit worktree, runs the project's tests, and restores the original afterwards.

use crate::{Outcome, failure};
use fallow_mutation::{MutationOptions, Operator, SourceKind, instrument};
use serde::Deserialize;
use std::path::Path;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct MutateOptions {
    /// Operator names (`relational-operator`, ...); empty keeps Fallow's default set.
    operators: Vec<String>,
    /// Per root-relative path, inclusive 1-based line ranges that keep a mutant.
    lines: std::collections::BTreeMap<String, Vec<(u32, u32)>>,
}

fn operators(names: &[String]) -> Result<Vec<Operator>, crate::Failure> {
    if names.is_empty() {
        return Ok(Operator::DEFAULT.to_vec());
    }
    names
        .iter()
        .map(|name| {
            Operator::from_name(name)
                .ok_or_else(|| failure("options-invalid", format!("unknown operator {name}")))
        })
        .collect()
}

/// Byte ranges of the given 1-based inclusive line ranges.
fn byte_ranges(source: &str, lines: &[(u32, u32)]) -> Vec<(u32, u32)> {
    let mut starts = vec![0u32];
    for (index, byte) in source.bytes().enumerate() {
        if byte == b'\n' {
            starts.push(u32::try_from(index + 1).unwrap_or(u32::MAX));
        }
    }
    let end_of = |line: u32| -> u32 {
        starts
            .get(line as usize)
            .copied()
            .unwrap_or(u32::try_from(source.len()).unwrap_or(u32::MAX))
    };
    lines
        .iter()
        .filter(|(start, end)| *start >= 1 && start <= end)
        .map(|(start, end)| {
            let from = starts
                .get((start - 1) as usize)
                .copied()
                .unwrap_or(u32::MAX);
            (from, end_of(*end))
        })
        .filter(|(from, to)| from < to)
        .collect()
}

fn file_result(
    root: &Path,
    path: &str,
    options: &MutateOptions,
    ops: &[Operator],
) -> serde_json::Value {
    let Some(kind) = SourceKind::from_path(path) else {
        return serde_json::json!({ "path": path, "error": "unsupported source kind" });
    };
    let source = match std::fs::read_to_string(root.join(path)) {
        Ok(source) => source,
        Err(error) => return serde_json::json!({ "path": path, "error": error.to_string() }),
    };
    let ranges = options
        .lines
        .get(path)
        .map(|lines| byte_ranges(&source, lines));
    let mutation = MutationOptions {
        operators: ops.to_vec(),
        ranges,
        record_exports: false,
    };
    match instrument(&source, path, kind, &mutation) {
        Err(error) => serde_json::json!({ "path": path, "error": error.to_string() }),
        Ok(instrumented) => {
            let mutants: Vec<serde_json::Value> = instrumented
                .mutants
                .iter()
                .map(|mutant| {
                    serde_json::json!({
                        "id": mutant.id.as_str(),
                        "operator": mutant.operator.as_str(),
                        "line": mutant.line,
                        "column": mutant.column,
                        "span": [mutant.span.0, mutant.span.1],
                        "original": mutant.original,
                        "replacement": mutant.replacement,
                        "function": mutant.enclosing_function.as_ref().and_then(|f| f.name.clone()),
                        "change": { "from": mutant.change.from, "to": mutant.change.to },
                    })
                })
                .collect();
            serde_json::json!({ "path": path, "code": instrumented.code, "mutants": mutants })
        }
    }
}

/// `mutate`: `files` are root-relative sources; one entry per file, with an `error` instead of
/// `code` when the file cannot be instrumented.
pub(crate) fn mutate(root: &str, files: &[String], raw: &serde_json::Value) -> Outcome {
    let options: MutateOptions = if raw.is_null() {
        MutateOptions::default()
    } else {
        serde_json::from_value(raw.clone())
            .map_err(|error| failure("options-invalid", error.to_string()))?
    };
    let ops = operators(&options.operators)?;
    let root = Path::new(root);
    let results: Vec<serde_json::Value> = files
        .iter()
        .map(|path| file_result(root, path, &options, &ops))
        .collect();
    Ok(serde_json::json!({ "files": results }))
}
