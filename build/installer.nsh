; ARIADNE's own steps in electron-builder's NSIS installer (electron-builder.cjs, nsis.include).
;
; Start at login is Windows' own setting, the HKCU Run value "ARIADNE", and nothing else owns it: a fresh install turns
; it on, the Setup screen's switch turns it on or off (src/runner/loginitem.ts), an update leaves it as the engineer
; left it, and a real uninstall takes it away.
;
; An update is an install run with --updated (ARIADNE's own install helper passes it, and electron-builder passes it to
; the old uninstaller it runs first), so ${isUpdated} is the update's mark in both macros below.
;
; The engineer's data (%LOCALAPPDATA%\work-loop: jobs, repos.json, worktrees, repos ARIADNE cloned, logs; and
; %APPDATA%\work-loop, Electron's own) is kept by every uninstall unless the engineer says Yes to deleting it, or a
; silent uninstall is given --delete-ariadne-data. An update's uninstall never deletes it. The delete goes through the
; shipped safe-remove, run on ARIADNE.exe as node, which unlinks every link and junction before deleting anything, so
; it never deletes through one into another folder (a recursive delete through a worktree's node_modules link once
; deleted another checkout). RMDir /r is never used on the data.

!define ARIADNE_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define ARIADNE_RUN_VALUE "ARIADNE"
!define ARIADNE_SAFE_REMOVE "$INSTDIR\resources\app\scripts\safe-remove\safe-remove.cjs"

!macro customInstall
  ${ifNot} ${isUpdated}
    WriteRegStr HKCU "${ARIADNE_RUN_KEY}" "${ARIADNE_RUN_VALUE}" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
  ${endIf}
!macroend

; Deletes one data folder through safe-remove. A folder it can't prove safe to delete is left whole, and said.
!macro ariadneRemoveData DIR
  ${If} ${FileExists} "${DIR}\*.*"
    System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")i'
    nsExec::ExecToLog '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "${ARIADNE_SAFE_REMOVE}" "${DIR}"'
    Pop $R2
    ${If} $R2 != "0"
    ${AndIf} $ariadneAsk == "1"
      MessageBox MB_OK|MB_ICONEXCLAMATION "ARIADNE couldn't safely delete ${DIR}, so it is left as it was. Delete it by hand if you want it gone."
    ${EndIf}
  ${EndIf}
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "${ARIADNE_RUN_KEY}" "${ARIADNE_RUN_VALUE}"

    Var /GLOBAL ariadneDelete
    Var /GLOBAL ariadneAsk
    StrCpy $ariadneDelete "0"
    StrCpy $ariadneAsk "0"
    ${GetParameters} $R0
    ClearErrors
    ${GetOptions} $R0 "--delete-ariadne-data" $R1
    ${IfNot} ${Errors}
      StrCpy $ariadneDelete "1"
    ${Else}
      ; Asked only when the engineer ran it (no /S on the command line): the one-click uninstaller turns itself silent
      ; after its own "Are you sure?", so ${Silent} can't tell. No /SD on purpose: the question shows, and No is the
      ; default button, so Enter keeps the data.
      ClearErrors
      ${GetOptions} $R0 "/S" $R1
      ${If} ${Errors}
        StrCpy $ariadneAsk "1"
        MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Also delete your ARIADNE data?$\r$\n$\r$\nThat is your jobs and their history, your repo list, the job folders, and the repos ARIADNE cloned for you, which may hold work you haven't pushed.$\r$\n$\r$\nNo keeps it all, for when you install ARIADNE again." IDNO +2
        StrCpy $ariadneDelete "1"
      ${EndIf}
    ${EndIf}

    ${If} $ariadneDelete == "1"
      !insertmacro ariadneRemoveData "$LOCALAPPDATA\work-loop"
      !insertmacro ariadneRemoveData "$APPDATA\work-loop"
    ${EndIf}
  ${endIf}
!macroend
