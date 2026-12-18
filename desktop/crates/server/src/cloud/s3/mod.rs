//! S3 兼容对象存储（R2 / B2 / MinIO / COS / OSS 共用一套协议）。
//!
//! 三条硬约束（照搬现版 `s3.py`，都不是可选项）：
//!
//! 1. **签名必须自己算**（`core::sigv4`，已过 AWS 官方向量）。
//! 2. **必须 path-style**（`<endpoint>/<bucket>/<key>`）：R2/B2/MinIO/COS/OSS 都认，
//!    virtual-host 风格要额外配域名，对个人用户是纯负担。
//! 3. **公开读靠桶自己的地址**（`publicBase`），不经过我们的中转 —— 多绕一跳只是变慢。
//!
//! 一个真踩过的坑：**列目录必须按本地名找 XML 节点**。回包带 `xmlns`，
//! 按字面量找 `Contents` 会一个都找不到 → 桶里 1882 个对象、界面写「云端 0 本」。
//! 见 `super::xml` 的模块注释。

use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use serde_json::{json, Map, Value};
use mh_core::media;
use mh_core::sigv4::{self, SignInput};
use super::xml;
use super::{
    BoxFut, DResult, Driver, HttpRequest, HttpResponseWithHeaders, PackRef, Transport, Usage,
};

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
