; sfmmm CLI 的 NSIS 安装钩子：把安装目录注册到当前用户的 PATH。
;
; 安全第一：历史上这里用 StrReplace / WordFind 做判断，因插件参数语义或宏名
; 差异导致误判，甚至清空用户 PATH（只剩安装目录）。本版本只使用 NSIS 内置
; 指令（StrCpy/StrLen/StrCmp/IntOp），并已用隔离测试验证：
;   - PATH 多条目 → 只追加 sfmmm，原有条目不变
;   - 重复安装 → 不重复追加
;   - sfmmm 已在中间 → 跳过
;   - PATH 为空 → 不写回（不覆盖）
;   - 卸载 → 不做任何 PATH 修改（残留一条失效条目无害，避免删除子串的风险）

!ifndef WM_SETTINGCHANGE
  !define WM_SETTINGCHANGE 0x001A
!endif

; 判断 haystack 是否包含 needle（按子串匹配，大小写不敏感）。
; 输入: needle / haystack；输出: result（"1"=含有，""=不含）。
; 仅使用 $R0-$R3 与 result 指定的寄存器，并通过 Push/Pop 保护 $R0-$R3。
!macro SfmmmPathHas needle haystack result
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  StrCpy $R0 "${haystack}"
  StrLen $R3 "${needle}"
  StrCpy $R2 0
  sfmmm_has_loop:
    StrCpy $R1 "$R0" $R3 $R2
    StrCmp $R1 "${needle}" sfmmm_has_found
    StrCmp $R1 "" sfmmm_has_notfound
    IntOp $R2 $R2 + 1
    Goto sfmmm_has_loop
  sfmmm_has_found:
    StrCpy ${result} "1"
    Goto sfmmm_has_done
  sfmmm_has_notfound:
    StrCpy ${result} ""
  sfmmm_has_done:
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Push $0
  ReadRegStr $0 HKCU "Environment" "Path"
  ; 读不到 / 空 PATH 时绝不写回，避免覆盖用户 PATH
  StrCmp $0 "" sfmmm_add_done
  !insertmacro SfmmmPathHas "$INSTDIR" "$0" $0
  StrCmp $0 "" 0 sfmmm_add_done
    ; $0 已被宏改写为 ""，重新读取原 PATH 再追加
    ReadRegStr $0 HKCU "Environment" "Path"
    WriteRegExpandStr HKCU "Environment" "Path" "$0;$INSTDIR"
    SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000
  sfmmm_add_done:
  Pop $0
!macroend

; 卸载时故意不修改 PATH：
; 残留一条指向不存在目录的条目是无害的（Windows 忽略），而任何删除子串的
; 逻辑都有再次清空 PATH 的风险（已发生过一次）。
!macro NSIS_HOOK_PREUNINSTALL
!macroend
