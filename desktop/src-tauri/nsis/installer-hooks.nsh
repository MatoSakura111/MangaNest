# MangaNest NSIS 安装钩子
#
# 为什么只写钩子、不改官方模板：快捷方式 / 开始菜单 / 控制面板条目 / 卸载器 /
# WebView2 引导安装都由 Tauri 的 installer.nsi 生成；改模板等于把那一整套复制
# 进来自己维护。这里只补官方模板不做、而本软件必须做的三件事：
#   1. 安装前关掉正在运行的 MangaNest（exe 与 vendor\libmpv\*.dll 会被占用）；
#   2. 安装后建好 data\ 与 extras\enhance\，并记录安装形态；
#   3. 卸载默认**保留**用户数据，只有显式 /DELETEAPPDATA 才删。
#
# 数据口径：data\ 里是书架索引、阅读进度、封面缓存与云端
# 连接密钥。卸载时删掉它等于把用户几年的库清零，所以默认一律保留。
#
# ⚠ 本文件在模板的 `!include "StrFunc.nsh"` 与 `${StrCase}` / `${StrLoc}` 之后
#    include，所以 LogicLib 的 ${If} 与 StrFunc 的 ${StrLoc} 都能直接用。

!macro NSIS_HOOK_PREINSTALL
  # 覆盖安装时旧进程占着 MangaNest.exe，官方 CheckIfAppIsRunning 会弹窗让用户
  # 自己关；这里先直接关掉，与 tools/deploy.ps1 的口径一致（G6：部署前直接关）。
  # UPD-04：旧便携版镜像名是 MangaNest-自用版.exe，只杀 MangaNest.exe 会漏掉它，
  # 新进程会被单实例插件聚焦回旧版本；这里按精确镜像名杀两种变体并轮询等它们退出
  # （不能用 MangaNest*.exe 通配，否则会连正在运行的安装器 setup.exe 一起杀掉）。
  StrCpy $2 0
  mhKillLoop:
  nsExec::Exec 'taskkill /F /IM MangaNest.exe'
  Pop $0
  nsExec::Exec 'taskkill /F /IM "MangaNest-自用版.exe"'
  Pop $0
  Sleep 300
  nsExec::ExecToStack 'cmd /c tasklist /FI "IMAGENAME eq MangaNest.exe" | findstr /I "MangaNest.exe"'
  Pop $0
  Pop $1
  StrCmp $1 "" mhKillCheckPortable
  Goto mhKillRetry
  mhKillCheckPortable:
  nsExec::ExecToStack 'cmd /c tasklist /FI "IMAGENAME eq MangaNest-自用版.exe" | findstr /I "MangaNest-自用版.exe"'
  Pop $0
  Pop $1
  StrCmp $1 "" mhKillDone
  mhKillRetry:
  IntOp $2 $2 + 1
  IntCmp $2 10 mhKillDone
  Goto mhKillLoop
  mhKillDone:

  # data\ 必须落在 exe 旁边（crates/server/src/state.rs::resolve_dirs），
  # 装进 Program Files 后普通用户写不进去，首启就是「连接全没了」。
  # 默认目录 %LOCALAPPDATA%\MangaNest 不会命中这段，只有用户手改才需要拦。
  ${StrLoc} $0 "$INSTDIR" "$PROGRAMFILES64" ">"
  ${If} $0 == "0"
    MessageBox MB_ICONEXCLAMATION|MB_OK "不能安装到 Program Files。$\r$n$\r$nMangaNest 的书架索引与阅读进度保存在程序目录的 data 文件夹里，Program Files 下普通用户没有写入权限，装完无法保存数据。$\r$n$\r$n请换一个当前用户可写的目录（默认 $LOCALAPPDATA\MangaNest 即可）。"
    Abort
  ${EndIf}
  ${StrLoc} $0 "$INSTDIR" "$PROGRAMFILES" ">"
  ${If} $0 == "0"
    MessageBox MB_ICONEXCLAMATION|MB_OK "不能安装到 Program Files。$\r$n$\r$nMangaNest 的书架索引与阅读进度保存在程序目录的 data 文件夹里，Program Files 下普通用户没有写入权限，装完无法保存数据。$\r$n$\r$n请换一个当前用户可写的目录（默认 $LOCALAPPDATA\MangaNest 即可）。"
    Abort
  ${EndIf}

  # 旧版本装在别的目录：卸载注册表键（...\Uninstall\MangaNest）按产品名共用，
  # 直接装到新目录会覆盖旧条目，旧目录里的程序文件就变成永远卸不掉的孤儿
  # （桌面快捷方式也可能还指着旧目录）。这里先把旧目录静默卸载掉（/S 保留 data），
  # 再继续安装到新目录。
  ReadRegStr $R0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}" "UninstallString"
  ${If} $R0 == ""
    ReadRegStr $R0 HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}" "UninstallString"
  ${EndIf}
  ${If} $R0 != ""
    StrCpy $R1 $R0 1
    ${If} $R1 == '"'
      StrCpy $R0 $R0 -1 1
      StrCpy $R0 $R0 -1
    ${EndIf}
    ${GetParent} $R0 $R2
    ${If} $R2 != ""
    ${AndIf} $R2 != $INSTDIR
      ${If} ${FileExists} "$R2\uninstall.exe"
        DetailPrint "先卸载旧目录：$R2"
        ExecWait '"$R2\uninstall.exe" /S _?=$R2' $R3
        Sleep 800
        Delete "$R2\uninstall.exe"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  # 只建空目录，不预写 config.json：缺的键由 mh_core::store::defaults() 在首启补齐，
  # mangaRoot 自动指向 data\manga。预写配置会让换机的人拿到上一台机器的路径。
  CreateDirectory "$INSTDIR\data"
  CreateDirectory "$INSTDIR\extras"
  CreateDirectory "$INSTDIR\extras\enhance"

  # 安装形态标记：软件据此判断「我是安装版」还是「便携版」。
  # 便携版没有这条值 —— 检查更新只打开下载页，不尝试自替换。
  WriteRegStr HKCU "Software\MangaNest" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\MangaNest" "Edition" "clean"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  # 同 PREINSTALL：卸载前也按精确镜像名清掉两种变体并等待退出（不误杀安装器/卸载器）。
  StrCpy $2 0
  mhUKillLoop:
  nsExec::Exec 'taskkill /F /IM MangaNest.exe'
  Pop $0
  nsExec::Exec 'taskkill /F /IM "MangaNest-自用版.exe"'
  Pop $0
  Sleep 300
  nsExec::ExecToStack 'cmd /c tasklist /FI "IMAGENAME eq MangaNest.exe" | findstr /I "MangaNest.exe"'
  Pop $0
  Pop $1
  StrCmp $1 "" mhUKillCheckPortable
  Goto mhUKillRetry
  mhUKillCheckPortable:
  nsExec::ExecToStack 'cmd /c tasklist /FI "IMAGENAME eq MangaNest-自用版.exe" | findstr /I "MangaNest-自用版.exe"'
  Pop $0
  Pop $1
  StrCmp $1 "" mhUKillDone
  mhUKillRetry:
  IntOp $2 $2 + 1
  IntCmp $2 10 mhUKillDone
  Goto mhUKillLoop
  mhUKillDone:

  # 快捷方式清理：官方模板只在 .lnk 的目标**恰好等于** $INSTDIR\MangaNest.exe 时才删。
  # 换过安装目录 / 旧版留下的同名快捷方式会变成「卸载后桌面还有残影」：双击报错时
  # Explorer 把图标刷掉、刷新后又回来。卸载（非 /UPDATE）时按产品名直接清掉。
  ${If} $UpdateMode <> 1
    !insertmacro UnpinShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
    Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}\${PRODUCTNAME}.lnk"
    Delete "$SMPROGRAMS\${PRODUCTNAME}\${PRODUCTNAME}.lnk"
    RMDir "$SMPROGRAMS\${PRODUCTNAME}"
  ${EndIf}

  # 官方模板的 /DELETEAPPDATA 只清 $LOCALAPPDATA\${BUNDLEID}（WebView2 缓存），
  # 不是我们的 data\。所以这里自己判：
  #   /DELETEAPPDATA  → 删 data 与 extras（用户明确要清干净）
  #   /S 静默卸载     → 保留（脚本化卸载不该顺手毁数据）
  #   交互式          → 问一次，默认按钮是「否」= 保留
  ${If} $DeleteAppDataCheckboxState = 1
    RMDir /r "$INSTDIR\data"
    RMDir /r "$INSTDIR\extras"
  ${ElseIf} ${Silent}
    # 静默卸载：什么都不删
  ${Else}
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时删除 MangaNest 的个人数据？$\r$n$\r$n包括：书架索引、阅读进度、封面缓存、云端连接配置（$INSTDIR\data），以及按需下载的插帧引擎（$INSTDIR\extras）。$\r$n$\r$n选择「否」只卸载软件，数据原样保留，重新安装到同一目录后可以直接继续用。" IDYES mhDelData
    Goto mhKeepData
    mhDelData:
    RMDir /r "$INSTDIR\data"
    RMDir /r "$INSTDIR\extras"
    mhKeepData:
  ${EndIf}

  # 保留数据时留一份说明：用户下次回来知道东西在哪。
  ${If} ${FileExists} "$INSTDIR\data"
    FileOpen $0 "$INSTDIR\卸载说明.txt" w
    FileWrite $0 "MangaNest 已卸载，但你的个人数据仍然保留在这里：$\r$n$\r$n  $INSTDIR\data     书架索引、阅读进度、封面缓存、云端连接配置$\r$n  $INSTDIR\extras   按需下载的插帧引擎$\r$n$\r$n重新安装到同一目录后可以直接继续使用；确认不再需要时可以整个目录删除。$\r$n"
    FileClose $0
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  # 安装形态标记跟着卸载一起清掉，否则重装成便携版后仍会被认成安装版。
  DeleteRegKey HKCU "Software\MangaNest"
!macroend
