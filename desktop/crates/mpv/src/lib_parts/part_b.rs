use super::*;

/// 把 `Vec<Filter>` 变成 mpv 的 `vf` node 树：
/// `ARRAY[ MAP{ name, label?, params: MAP{...} } ]`。
///
/// 为什么不用字符串：`vf` 是 `obj_settings` 属性，字符串入口直接报
/// "unsupported format for accessing property"；而 `command("vf","add",...)`
/// 会按 `:` 切子参数，Windows 路径里的 `D:` 一定被切坏。
pub fn set_vf(api: &Api, h: *mut c_void, filters: &[Filter]) -> Result<(), String> {
    let mut a = Arena::default();
    let mut arr_vals: Vec<MpvNode> = Vec::with_capacity(filters.len());

    for f in filters {
        let mut keys: Vec<*mut c_char> = Vec::with_capacity(3);
        let mut vals: Vec<MpvNode> = Vec::with_capacity(3);

        keys.push(a.s("name"));
        vals.push(MpvNode { u: MpvNodeU { string: a.s(&f.name) }, format: MPV_FORMAT_STRING });

        if let Some(label) = &f.label {
            keys.push(a.s("label"));
            vals.push(MpvNode {
                u: MpvNodeU { string: a.s(label) },
                format: MPV_FORMAT_STRING,
            });
        }

        let mut pk: Vec<*mut c_char> = Vec::with_capacity(f.params.len());
        let mut pv: Vec<MpvNode> = Vec::with_capacity(f.params.len());
        for (k, v) in &f.params {
            pk.push(a.s(k));
            pv.push(param_node(v, &mut a));
        }
        let params = a.list(pv, pk);
        keys.push(a.s("params"));
        vals.push(MpvNode { u: MpvNodeU { list: params }, format: MPV_FORMAT_NODE_MAP });

        let entry = a.list(vals, keys);
        arr_vals.push(MpvNode { u: MpvNodeU { list: entry }, format: MPV_FORMAT_NODE_MAP });
    }

    let arr = a.list(arr_vals, Vec::new());
    let node = MpvNode { u: MpvNodeU { list: arr }, format: MPV_FORMAT_NODE_ARRAY };
    let rc = unsafe {
        (api.set_property)(
            h,
            cstr("vf").as_ptr(),
            MPV_FORMAT_NODE,
            &node as *const _ as *mut c_void,
        )
    };
    if rc < 0 {
        Err(api_err(api, rc))
    } else {
        Ok(())
    }
}

/// 人话描述一条 vf 链（日志 / 单测用）：`rife[label=rife;model=v4.6]`。
pub fn describe(filters: &[Filter]) -> String {
    filters
        .iter()
        .map(|f| {
            let mut s = f.name.clone();
            let mut parts: Vec<String> = Vec::new();
            if let Some(l) = &f.label {
                parts.push(format!("label={l}"));
            }
            for (k, v) in &f.params {
                let v = match v {
                    Param::Str(x) => x.clone(),
                    Param::Int(x) => x.to_string(),
                    Param::Flag(x) => if *x { "1".into() } else { "0".into() },
                };
                parts.push(format!("{k}={v}"));
            }
            if !parts.is_empty() {
                s.push('[');
                s.push_str(&parts.join(";"));
                s.push(']');
            }
            s
        })
        .collect::<Vec<_>>()
        .join(",")
}

/// mpv node 的只读副本。`vf-metadata/<label>` 是 MAP，读它必须走 NODE。
#[derive(Clone, Debug, PartialEq)]
pub enum NodeVal {
    None,
    Str(String),
    Flag(bool),
    Int(i64),
    Double(f64),
    List(Vec<NodeVal>),
    Map(Vec<(String, NodeVal)>),
}

impl NodeVal {
    pub fn as_f64(&self) -> Option<f64> {
        match self {
            NodeVal::Int(v) => Some(*v as f64),
            NodeVal::Double(v) => Some(*v),
            NodeVal::Str(s) => s.parse().ok(),
            NodeVal::Flag(b) => Some(if *b { 1.0 } else { 0.0 }),
            _ => None,
        }
    }

    pub fn as_i64(&self) -> Option<i64> {
        match self {
            NodeVal::Int(v) => Some(*v),
            NodeVal::Flag(b) => Some(i64::from(*b)),
            NodeVal::Double(v) => Some(*v as i64),
            NodeVal::Str(s) => s.parse().ok(),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            NodeVal::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn get(&self, key: &str) -> Option<&NodeVal> {
        match self {
            NodeVal::Map(m) => m.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
}

/// 读一个 node 属性（`vf-metadata/rife`、`video-params` 等）。
pub fn get_node(api: &Api, h: *mut c_void, name: &str) -> Option<NodeVal> {
    let mut node = MpvNode { u: MpvNodeU { int64: 0 }, format: MPV_FORMAT_NONE };
    let rc = unsafe {
        (api.get_property)(
            h,
            cstr(name).as_ptr(),
            MPV_FORMAT_NODE,
            &mut node as *mut _ as *mut c_void,
        )
    };
    if rc < 0 {
        return None;
    }
    let v = unsafe { walk_node(&node) };
    unsafe { (api.free_node_contents)(&mut node) };
    Some(v)
}

pub(super) unsafe fn walk_node(n: &MpvNode) -> NodeVal {
    match n.format {
        MPV_FORMAT_STRING => {
            if n.u.string.is_null() {
                NodeVal::None
            } else {
                NodeVal::Str(CStr::from_ptr(n.u.string).to_string_lossy().to_string())
            }
        }
        MPV_FORMAT_FLAG => NodeVal::Flag(n.u.flag != 0),
        MPV_FORMAT_INT64 => NodeVal::Int(n.u.int64),
        MPV_FORMAT_DOUBLE => NodeVal::Double(n.u.double_),
        MPV_FORMAT_NODE_ARRAY | MPV_FORMAT_NODE_MAP => {
            let l = n.u.list;
            if l.is_null() {
                return NodeVal::List(Vec::new());
            }
            let l = &*l;
            let num = l.num.max(0) as usize;
            let mut vals = Vec::with_capacity(num);
            for i in 0..num {
                vals.push(walk_node(&*l.values.add(i)));
            }
            if n.format == MPV_FORMAT_NODE_MAP {
                let mut map = Vec::with_capacity(num);
                for (i, v) in vals.into_iter().enumerate() {
                    let key = if l.keys.is_null() {
                        String::new()
                    } else {
                        let p = *l.keys.add(i);
                        if p.is_null() {
                            String::new()
                        } else {
                            CStr::from_ptr(p).to_string_lossy().to_string()
                        }
                    };
                    map.push((key, v));
                }
                NodeVal::Map(map)
            } else {
                NodeVal::List(vals)
            }
        }
        _ => NodeVal::None,
    }
}

/// 一个已初始化的 mpv 实例。
///
/// 生命周期：`Player::new` → 用 → `Player::terminate`（**必须显式调**，
/// 顺序是 quit → 事件线程退出 → terminate_destroy，见应用侧 shutdown）。
/// 故意不实现 `Drop`：`mpv_terminate_destroy` 会等在途命令结束，
/// 在 Drop 里做会阻塞在不可预期的线程上。
pub struct Player {
    pub(super) backend: Arc<Backend>,
    pub(super) handle: *mut c_void,
}

unsafe impl Send for Player {}

unsafe impl Sync for Player {}

impl Player {
    /// 创建并初始化。`options` 在 `mpv_initialize` **之前**写入 ——
    /// `video-sync` / `hwdec` 这类选项初始化后再改会被部分版本忽略。
    pub fn new(backend: Arc<Backend>, options: &[(String, String)]) -> Result<Self, String> {
        let api = &backend.api;
        let h = unsafe { (api.create)() };
        if h.is_null() {
            return Err("mpv_create 失败".into());
        }
        for (k, v) in options {
            let rc = unsafe { (api.set_option_string)(h, cstr(k).as_ptr(), cstr(v).as_ptr()) };
            if rc < 0 {
                tracing_warn(k, v, &api_err(api, rc));
            }
        }
        let rc = unsafe { (api.initialize)(h) };
        if rc < 0 {
            let e = api_err(api, rc);
            unsafe { (api.terminate_destroy)(h) };
            return Err(e);
        }
        Ok(Self { backend, handle: h })
    }

    pub fn handle(&self) -> *mut c_void {
        self.handle
    }

    pub fn api(&self) -> &Api {
        &self.backend.api
    }

    pub fn backend(&self) -> &Arc<Backend> {
        &self.backend
    }

    pub fn set_option(&self, k: &str, v: &str) -> bool {
        let rc = unsafe {
            (self.api().set_option_string)(self.handle, cstr(k).as_ptr(), cstr(v).as_ptr())
        };
        if rc < 0 {
            tracing_warn(k, v, &api_err(self.api(), rc));
            false
        } else {
            true
        }
    }

    pub fn set_property(&self, k: &str, v: &str) -> Result<(), String> {
        set_prop(self.api(), self.handle, k, v)
    }

    pub fn get_string(&self, k: &str) -> Option<String> {
        get_string(self.api(), self.handle, k)
    }

    pub fn get_i64(&self, k: &str) -> Option<i64> {
        get_i64(self.api(), self.handle, k)
    }

    pub fn get_double(&self, k: &str) -> Option<f64> {
        get_double(self.api(), self.handle, k)
    }

    pub fn get_flag(&self, k: &str) -> Option<bool> {
        get_flag(self.api(), self.handle, k)
    }

    pub fn get_node(&self, k: &str) -> Option<NodeVal> {
        get_node(self.api(), self.handle, k)
    }

    pub fn command(&self, args: &[&str]) -> Result<(), String> {
        command(self.api(), self.handle, args)
    }

    pub fn observe(&self, name: &str, fmt: c_int) {
        unsafe {
            (self.api().observe_property)(self.handle, 1, cstr(name).as_ptr(), fmt);
        }
    }

    pub fn request_log(&self, level: &str) {
        unsafe { (self.api().request_log_messages)(self.handle, cstr(level).as_ptr()) };
    }

    /// 取下一个事件。超时返回 `None`。事件里的 `data` 只在下一次调用前有效。
    pub fn wait_event(&self, timeout: f64) -> Option<MpvEvent> {
        let p = unsafe { (self.api().wait_event)(self.handle, timeout) };
        if p.is_null() {
            None
        } else {
            Some(unsafe { *p })
        }
    }

    pub fn set_vf(&self, filters: &[Filter]) -> Result<(), String> {
        set_vf(self.api(), self.handle, filters)
    }

    /// 只清空 vf。
    pub fn clear_vf(&self) -> Result<(), String> {
        set_vf(self.api(), self.handle, &[])
    }

    /// 结束。调用方必须已经让事件线程退出（否则 wait_event 摸到已释放的 handle）。
    pub fn terminate(self) {
        unsafe { (self.backend.api.terminate_destroy)(self.handle) };
    }
}

/// 应用侧没有 tracing 依赖时也要能看见"选项被拒"，这里只走标准错误。
/// 生产里 mpv 的日志本来就会转到 tracing；这一行是兜底。
pub(super) fn tracing_warn(k: &str, v: &str, err: &str) {
    eprintln!("[mh-mpv] 选项/属性被拒：{k}={v}（{err}）");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn describe_is_stable() {
        let f = Filter::new("rife")
            .label("rife")
            .str("model", "v4.6")
            .int("workers", 2)
            .int("height", 720);
        assert_eq!(describe(&[f]), "rife[label=rife;model=v4.6;workers=2;height=720]");
        assert_eq!(describe(&[]), "");
    }

    /// 真的把 node 树走一遍：确认数组/映射/键值/类型都对。
    /// 不能只测 `describe` —— 那个函数根本不碰 mpv 的结构。
    #[test]
    fn vf_node_tree_shape() {
        let f = Filter::new("rife")
            .label("rife")
            .str("model", "v4.6")
            .int("workers", 2)
            .flag("debug", true);
        let mut a = Arena::default();
        // 复刻 set_vf 的构造过程（不调 mpv），再遍历。
        let mut keys = vec![a.s("name")];
        let mut vals = vec![MpvNode {
            u: MpvNodeU { string: a.s("rife") },
            format: MPV_FORMAT_STRING,
        }];
        keys.push(a.s("label"));
        vals.push(MpvNode { u: MpvNodeU { string: a.s("rife") }, format: MPV_FORMAT_STRING });
        let mut pk = Vec::new();
        let mut pv = Vec::new();
        for (k, v) in &f.params {
            pk.push(a.s(k));
            pv.push(param_node(v, &mut a));
        }
        let params = a.list(pv, pk);
        keys.push(a.s("params"));
        vals.push(MpvNode { u: MpvNodeU { list: params }, format: MPV_FORMAT_NODE_MAP });
        let entry = a.list(vals, keys);
        let arr = MpvNode {
            u: MpvNodeU {
                list: a.list(
                    vec![MpvNode { u: MpvNodeU { list: entry }, format: MPV_FORMAT_NODE_MAP }],
                    Vec::new(),
                ),
            },
            format: MPV_FORMAT_NODE_ARRAY,
        };

        unsafe {
            let arr = &arr;
            assert_eq!(arr.format, MPV_FORMAT_NODE_ARRAY);
            let arr = &*arr.u.list;
            assert_eq!(arr.num, 1);
            let map = &*arr.values;
            assert_eq!(map.format, MPV_FORMAT_NODE_MAP);
            let list = &*map.u.list;
            assert_eq!(list.num, 3, "name + label + params");
            assert!(!list.keys.is_null());
            let k0 = CStr::from_ptr(*list.keys).to_string_lossy().to_string();
            assert_eq!(k0, "name");
            let pm = (*list.values.add(2)).u.list;
            assert_eq!((*pm).num, 3, "model + workers + debug");
            let wk = CStr::from_ptr(*(*pm).keys.add(1)).to_string_lossy().to_string();
            assert_eq!(wk, "workers");
            // 所有参数都必须是字符串（见 param_node 的注释）
            let wv = (*((*pm).values.add(1))).u.string;
            assert_eq!(CStr::from_ptr(wv).to_string_lossy(), "2");
            assert_eq!((*((*pm).values.add(1))).format, MPV_FORMAT_STRING);
        }
    }

    #[test]
    fn empty_vf_is_empty_array() {
        let mut a = Arena::default();
        let arr = a.list(Vec::new(), Vec::new());
        unsafe {
            assert_eq!((*arr).num, 0);
            assert!((*arr).values.is_null());
            assert!((*arr).keys.is_null());
        }
    }

    #[test]
    fn node_walk_reads_metadata_map() {
        let mut a = Arena::default();
        let keys = vec![a.s("model"), a.s("ms"), a.s("bypass")];
        let vals = vec![
            MpvNode { u: MpvNodeU { string: a.s("v4.6") }, format: MPV_FORMAT_STRING },
            MpvNode { u: MpvNodeU { double_: 18.5 }, format: MPV_FORMAT_DOUBLE },
            MpvNode { u: MpvNodeU { flag: 0 }, format: MPV_FORMAT_FLAG },
        ];
        let list = a.list(vals, keys);

        let node = MpvNode { u: MpvNodeU { list }, format: MPV_FORMAT_NODE_MAP };
        let v = unsafe { walk_node(&node) };
        assert_eq!(v.get("model").and_then(NodeVal::as_str), Some("v4.6"));
        assert_eq!(v.get("ms").and_then(NodeVal::as_f64), Some(18.5));
        assert_eq!(v.get("bypass").and_then(NodeVal::as_i64), Some(0));
    }
}

