use super::*;

pub const MPV_FORMAT_NONE: c_int = 0;

pub const MPV_FORMAT_STRING: c_int = 1;

pub const MPV_FORMAT_FLAG: c_int = 3;

pub const MPV_FORMAT_INT64: c_int = 4;

pub const MPV_FORMAT_DOUBLE: c_int = 5;

pub const MPV_FORMAT_NODE: c_int = 6;

pub const MPV_FORMAT_NODE_ARRAY: c_int = 7;

pub const MPV_FORMAT_NODE_MAP: c_int = 8;

pub const MPV_EVENT_NONE: c_int = 0;

pub const MPV_EVENT_SHUTDOWN: c_int = 1;

pub const MPV_EVENT_LOG_MESSAGE: c_int = 2;

pub const MPV_EVENT_START_FILE: c_int = 6;

pub const MPV_EVENT_END_FILE: c_int = 7;

pub const MPV_EVENT_FILE_LOADED: c_int = 8;

pub const MPV_EVENT_PLAYBACK_RESTART: c_int = 21;

pub const MPV_EVENT_PROPERTY_CHANGE: c_int = 22;

pub const MPV_END_FILE_REASON_EOF: c_int = 0;

pub const MPV_END_FILE_REASON_STOP: c_int = 2;

pub const MPV_END_FILE_REASON_QUIT: c_int = 3;

pub const MPV_END_FILE_REASON_ERROR: c_int = 4;

pub const MPV_END_FILE_REASON_REDIRECT: c_int = 5;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct MpvEvent {
    pub event_id: c_int,
    pub error: c_int,
    pub reply_userdata: u64,
    pub data: *mut c_void,
}

#[repr(C)]
pub struct MpvEventProperty {
    pub name: *const c_char,
    pub format: c_int,
    pub data: *mut c_void,
}

#[repr(C)]
pub struct MpvEventEndFile {
    pub reason: c_int,
    pub error: c_int,
    pub playlist_entry_id: i64,
    pub playlist_insert_id: i64,
    pub playlist_insert_num_entries: c_int,
}

#[repr(C)]
pub struct MpvEventLogMessage {
    pub prefix: *const c_char,
    pub level: *const c_char,
    pub text: *const c_char,
    pub log_level: c_int,
}

#[repr(C)]
pub struct MpvNode {
    pub u: MpvNodeU,
    pub format: c_int,
}

#[repr(C)]
pub union MpvNodeU {
    pub string: *mut c_char,
    pub flag: c_int,
    pub int64: i64,
    pub double_: f64,
    pub list: *mut MpvNodeList,
    pub ba: *mut c_void,
}

#[repr(C)]
pub struct MpvNodeList {
    pub num: c_int,
    pub values: *mut MpvNode,
    pub keys: *mut *mut c_char,
}

/// `mpv_render_param`（mpv/render.h）。内嵌软渲染用得到，留在同一张表里。
#[repr(C)]
pub struct RenderParam {
    pub kind: c_int,
    pub data: *mut c_void,
}

pub const RP_INVALID: c_int = 0;

pub const RP_API_TYPE: c_int = 1;

/// 软件渲染参数（无 GPU 离屏抽帧用，进度条悬停预览缩略图）。
pub const RP_SW_SIZE: c_int = 17;

pub const RP_SW_FORMAT: c_int = 18;

pub const RP_SW_STRIDE: c_int = 19;

pub const RP_SW_POINTER: c_int = 20;

/// `MPV_RENDER_PARAM_D3D11_INIT_PARAMS`：初始化时把**我们自己的** ID3D11Device 交给 mpv。
pub const RP_D3D11_INIT_PARAMS: c_int = 21;

/// `MPV_RENDER_PARAM_D3D11_FBO`：每帧告诉 mpv「画到这张纹理里」。
pub const RP_D3D11_FBO: c_int = 22;

pub const RENDER_UPDATE_FRAME: u64 = 1;

/// `MPV_RENDER_API_TYPE_D3D11` 的值（字符串指针，传给 RP_API_TYPE）。
pub const API_TYPE_D3D11: &[u8] = b"d3d11\0";

/// `MPV_RENDER_API_TYPE_SW` 的值（用于软件离屏帧抽取）。
pub const API_TYPE_SW: &[u8] = b"sw\0";

/// `mpv_d3d11_init_params`（mpv/render_d3d11.h）。
#[repr(C)]
pub struct D3d11InitParams {
    /// ID3D11Device*。libmpv 会自己 AddRef，调用方随后可以释放自己那份引用。
    pub device: *mut c_void,
}

/// `mpv_d3d11_fbo`：必须是初始化时那台设备上建的 2D 纹理。
#[repr(C)]
pub struct D3d11Fbo {
    pub tex: *mut c_void,
}

/// libmpv 的函数表。字段是 `pub` 的：应用侧还有少量地方要直接拿裸 handle 调。
///
/// `Copy`：全是函数指针，渲染线程要拿一份自己的副本（`Arc<Backend>` 里的搬不出来）。
#[derive(Clone, Copy)]
pub struct Api {
    pub create: unsafe extern "C" fn() -> *mut c_void,
    pub initialize: unsafe extern "C" fn(*mut c_void) -> c_int,
    pub terminate_destroy: unsafe extern "C" fn(*mut c_void),
    pub set_option_string:
        unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int,
    pub set_property_string:
        unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int,
    pub set_property:
        unsafe extern "C" fn(*mut c_void, *const c_char, c_int, *mut c_void) -> c_int,
    pub get_property:
        unsafe extern "C" fn(*mut c_void, *const c_char, c_int, *mut c_void) -> c_int,
    pub get_property_string: unsafe extern "C" fn(*mut c_void, *const c_char) -> *mut c_char,
    pub command: unsafe extern "C" fn(*mut c_void, *const *const c_char) -> c_int,
    pub command_async: unsafe extern "C" fn(*mut c_void, u64, *const *const c_char) -> c_int,
    pub observe_property: unsafe extern "C" fn(*mut c_void, u64, *const c_char, c_int) -> c_int,
    pub wait_event: unsafe extern "C" fn(*mut c_void, f64) -> *const MpvEvent,
    pub error_string: unsafe extern "C" fn(c_int) -> *const c_char,
    pub free: unsafe extern "C" fn(*mut c_void),
    pub request_log_messages: unsafe extern "C" fn(*mut c_void, *const c_char) -> c_int,
    /// `mpv_free_node_contents`：get_property(NODE) 拿到的树必须由它释放。
    pub free_node_contents: unsafe extern "C" fn(*mut MpvNode),
    pub render_create:
        unsafe extern "C" fn(*mut *mut c_void, *mut c_void, *mut RenderParam) -> c_int,
    pub render_render: unsafe extern "C" fn(*mut c_void, *mut RenderParam) -> c_int,
    pub render_update: unsafe extern "C" fn(*mut c_void) -> u64,
    /// `mpv_render_context_report_swap`：自绘上屏后必须告诉 mpv，
    /// 否则视频同步/estimated-vf-fps 会按“没显示”计时（24fps/0.32× 的根因）。
    pub render_report_swap: unsafe extern "C" fn(*mut c_void),
    pub render_set_update_callback:
        unsafe extern "C" fn(*mut c_void, Option<unsafe extern "C" fn(*mut c_void)>, *mut c_void),
    pub render_free: unsafe extern "C" fn(*mut c_void),
}

/// 函数指针指向这个库的代码段，必须同生共死。
pub struct Backend {
    pub(super) _lib: libloading::Library,
    pub api: Api,
}

impl Backend {
    /// 加载 `libmpv-2.dll`。**调用方负责先把依赖目录塞进搜索路径**
    /// （Windows 不会搜「被加载 DLL 自己的目录」，见应用侧 `load_backend`）。
    pub fn load(path: &Path) -> Result<Backend, String> {
        let lib = unsafe { libloading::Library::new(path) }
            .map_err(|e| format!("加载 {} 失败：{e}", path.display()))?;

        macro_rules! sym {
            ($name:literal, $ty:ty) => {{
                let s = unsafe { lib.get::<$ty>($name) }
                    .map_err(|e| format!("libmpv 缺符号 {}：{e}", stringify!($name)))?;
                *s
            }};
        }

        let api = Api {
            create: sym!(b"mpv_create\0", unsafe extern "C" fn() -> *mut c_void),
            initialize: sym!(b"mpv_initialize\0", unsafe extern "C" fn(*mut c_void) -> c_int),
            terminate_destroy: sym!(
                b"mpv_terminate_destroy\0",
                unsafe extern "C" fn(*mut c_void)
            ),
            set_option_string: sym!(
                b"mpv_set_option_string\0",
                unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int
            ),
            set_property: sym!(
                b"mpv_set_property\0",
                unsafe extern "C" fn(*mut c_void, *const c_char, c_int, *mut c_void) -> c_int
            ),
            set_property_string: sym!(
                b"mpv_set_property_string\0",
                unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int
            ),
            get_property: sym!(
                b"mpv_get_property\0",
                unsafe extern "C" fn(*mut c_void, *const c_char, c_int, *mut c_void) -> c_int
            ),
            get_property_string: sym!(
                b"mpv_get_property_string\0",
                unsafe extern "C" fn(*mut c_void, *const c_char) -> *mut c_char
            ),
            command: sym!(
                b"mpv_command\0",
                unsafe extern "C" fn(*mut c_void, *const *const c_char) -> c_int
            ),
            command_async: sym!(
                b"mpv_command_async\0",
                unsafe extern "C" fn(*mut c_void, u64, *const *const c_char) -> c_int
            ),
            observe_property: sym!(
                b"mpv_observe_property\0",
                unsafe extern "C" fn(*mut c_void, u64, *const c_char, c_int) -> c_int
            ),
            wait_event: sym!(
                b"mpv_wait_event\0",
                unsafe extern "C" fn(*mut c_void, f64) -> *const MpvEvent
            ),
            error_string: sym!(b"mpv_error_string\0", unsafe extern "C" fn(c_int) -> *const c_char),
            free: sym!(b"mpv_free\0", unsafe extern "C" fn(*mut c_void)),
            request_log_messages: sym!(
                b"mpv_request_log_messages\0",
                unsafe extern "C" fn(*mut c_void, *const c_char) -> c_int
            ),
            free_node_contents: sym!(
                b"mpv_free_node_contents\0",
                unsafe extern "C" fn(*mut MpvNode)
            ),
            render_create: sym!(
                b"mpv_render_context_create\0",
                unsafe extern "C" fn(*mut *mut c_void, *mut c_void, *mut RenderParam) -> c_int
            ),
            render_render: sym!(
                b"mpv_render_context_render\0",
                unsafe extern "C" fn(*mut c_void, *mut RenderParam) -> c_int
            ),
            render_update: sym!(
                b"mpv_render_context_update\0",
                unsafe extern "C" fn(*mut c_void) -> u64
            ),
            render_report_swap: sym!(
                b"mpv_render_context_report_swap\0",
                unsafe extern "C" fn(*mut c_void)
            ),
            render_set_update_callback: sym!(
                b"mpv_render_context_set_update_callback\0",
                unsafe extern "C" fn(
                    *mut c_void,
                    Option<unsafe extern "C" fn(*mut c_void)>,
                    *mut c_void
                )
            ),
            render_free: sym!(
                b"mpv_render_context_free\0",
                unsafe extern "C" fn(*mut c_void)
            ),
        };

        Ok(Backend { _lib: lib, api })
    }
}

pub fn cstr(s: &str) -> CString {
    CString::new(s.replace('\0', "")).unwrap_or_default()
}

pub fn api_err(api: &Api, code: c_int) -> String {
    unsafe {
        let p = (api.error_string)(code);
        if p.is_null() {
            format!("mpv 错误 {code}")
        } else {
            CStr::from_ptr(p).to_string_lossy().to_string()
        }
    }
}

pub fn get_string(api: &Api, h: *mut c_void, name: &str) -> Option<String> {
    unsafe {
        let p = (api.get_property_string)(h, cstr(name).as_ptr());
        if p.is_null() {
            return None;
        }
        let s = CStr::from_ptr(p).to_string_lossy().to_string();
        (api.free)(p as *mut c_void);
        Some(s)
    }
}

pub fn get_i64(api: &Api, h: *mut c_void, name: &str) -> Option<i64> {
    let mut v: i64 = 0;
    let rc = unsafe {
        (api.get_property)(
            h,
            cstr(name).as_ptr(),
            MPV_FORMAT_INT64,
            &mut v as *mut _ as *mut c_void,
        )
    };
    (rc >= 0).then_some(v)
}

pub fn get_double(api: &Api, h: *mut c_void, name: &str) -> Option<f64> {
    let mut v: f64 = 0.0;
    let rc = unsafe {
        (api.get_property)(
            h,
            cstr(name).as_ptr(),
            MPV_FORMAT_DOUBLE,
            &mut v as *mut _ as *mut c_void,
        )
    };
    (rc >= 0).then_some(v)
}

pub fn get_flag(api: &Api, h: *mut c_void, name: &str) -> Option<bool> {
    let mut v: c_int = 0;
    let rc = unsafe {
        (api.get_property)(
            h,
            cstr(name).as_ptr(),
            MPV_FORMAT_FLAG,
            &mut v as *mut _ as *mut c_void,
        )
    };
    (rc >= 0).then_some(v != 0)
}

pub fn set_prop(api: &Api, h: *mut c_void, name: &str, val: &str) -> Result<(), String> {
    let rc = unsafe { (api.set_property_string)(h, cstr(name).as_ptr(), cstr(val).as_ptr()) };
    if rc < 0 {
        Err(api_err(api, rc))
    } else {
        Ok(())
    }
}

pub fn command(api: &Api, h: *mut c_void, args: &[&str]) -> Result<(), String> {
    let cs: Vec<CString> = args.iter().map(|a| cstr(a)).collect();
    let mut ptrs: Vec<*const c_char> = cs.iter().map(|c| c.as_ptr()).collect();
    ptrs.push(std::ptr::null());
    let rc = unsafe { (api.command)(h, ptrs.as_ptr()) };
    if rc < 0 {
        Err(api_err(api, rc))
    } else {
        Ok(())
    }
}

/// 异步下发 mpv 命令（不阻塞等待解码/seek 落地），用于连按快进与拖动预览。
pub fn command_async(api: &Api, h: *mut c_void, args: &[&str]) -> Result<(), String> {
    let cs: Vec<CString> = args.iter().map(|a| cstr(a)).collect();
    let mut ptrs: Vec<*const c_char> = cs.iter().map(|c| c.as_ptr()).collect();
    ptrs.push(std::ptr::null());
    let rc = unsafe { (api.command_async)(h, 0, ptrs.as_ptr()) };
    if rc < 0 {
        Err(api_err(api, rc))
    } else {
        Ok(())
    }
}

/// 一个滤镜实例（`vf` 数组里的一项）。
#[derive(Clone, Debug, PartialEq)]
pub struct Filter {
    pub name: String,
    pub label: Option<String>,
    pub params: Vec<(String, Param)>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Param {
    Str(String),
    Int(i64),
    Flag(bool),
}

impl Filter {
    pub fn new(name: &str) -> Self {
        Self { name: name.to_string(), label: None, params: Vec::new() }
    }

    pub fn label(mut self, label: &str) -> Self {
        self.label = Some(label.to_string());
        self
    }

    pub fn str(mut self, k: &str, v: &str) -> Self {
        self.params.push((k.to_string(), Param::Str(v.to_string())));
        self
    }

    pub fn int(mut self, k: &str, v: i64) -> Self {
        self.params.push((k.to_string(), Param::Int(v)));
        self
    }

    pub fn flag(mut self, k: &str, v: bool) -> Self {
        self.params.push((k.to_string(), Param::Flag(v)));
        self
    }

    /// mpv 命令行的写法：`rife=model=v4.6:workers=2`。
    ///
    /// 只给**不含 Windows 路径**的滤镜用（rife/scale/crop…）。带路径的
    /// （vapoursynth）必须走 node，`:` 会被 mpv 当子参数分隔符切坏。
    pub fn to_arg(&self) -> String {
        let mut s = self.name.clone();
        if !self.params.is_empty() {
            let parts: Vec<String> = self
                .params
                .iter()
                .map(|(k, v)| {
                    let v = match v {
                        Param::Str(x) => x.clone(),
                        Param::Int(x) => x.to_string(),
                        Param::Flag(x) => if *x { "1".into() } else { "0".into() },
                    };
                    format!("{k}={v}")
                })
                .collect();
            s.push('=');
            s.push_str(&parts.join(":"));
        }
        s
    }
}

/// 稳定持有 node 树的所有内存（CString / 数组 / 列表）。
///
/// 关键点：`Box<[T]>` 一旦建好，堆地址不再变；CString 的字节缓冲也在堆上，
/// 所以 `Vec<CString>` 再扩容也不会让已发出的指针失效。
#[derive(Default)]
pub(super) struct Arena {
    pub(super) strings: Vec<CString>,
    pub(super) nodes: Vec<Box<[MpvNode]>>,
    pub(super) keys: Vec<Box<[*mut c_char]>>,
    pub(super) lists: Vec<Box<MpvNodeList>>,
}

impl Arena {
    pub(super) fn s(&mut self, v: &str) -> *mut c_char {
        /* 先把指针取出来再 push：`CString::as_ptr` 指向的是堆上的缓冲区，
           把它移进 Vec 只移动(CString 的)指针与长度，缓冲区地址不变，
           所以这个裸指针在 CString 被 drop 之前一直有效。 */
        let owned = cstr(v);
        let ptr = owned.as_ptr() as *mut c_char;
        self.strings.push(owned);
        ptr
    }

    pub(super) fn list(&mut self, values: Vec<MpvNode>, keys: Vec<*mut c_char>) -> *mut MpvNodeList {
        let values: Box<[MpvNode]> = values.into_boxed_slice();
        let keys: Box<[*mut c_char]> = keys.into_boxed_slice();
        let num = values.len() as c_int;
        let vp = if values.is_empty() {
            std::ptr::null_mut()
        } else {
            values.as_ptr() as *mut MpvNode
        };
        let kp = if keys.is_empty() {
            std::ptr::null_mut()
        } else {
            keys.as_ptr() as *mut *mut c_char
        };
        self.nodes.push(values);
        self.keys.push(keys);
        let list = Box::new(MpvNodeList { num, values: vp, keys: kp });
        let p = &*list as *const _ as *mut MpvNodeList;
        self.lists.push(list);
        p
    }
}

pub(super) fn param_node(p: &Param, a: &mut Arena) -> MpvNode {
    /* ⚠ mpv 的 `m_option_type_obj_settings_list` 只收 **字符串** 参数
       （options/m_option.c: `if (values[x].format != MPV_FORMAT_STRING) goto error`）。
       传 INT64/FLAG 会让整棵树被拒，错误串是
       "unsupported format for accessing property" —— 完全看不出是参数类型问题
       。所以这里统一序列化成字符串。 */
    let s = match p {
        Param::Str(s) => s.clone(),
        Param::Int(v) => v.to_string(),
        Param::Flag(v) => if *v { "1".to_string() } else { "0".to_string() },
    };
    MpvNode { u: MpvNodeU { string: a.s(&s) }, format: MPV_FORMAT_STRING }
}

