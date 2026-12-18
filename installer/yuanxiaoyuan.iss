; ============================================================
; 元小元活动助手 · Inno Setup 6 安装脚本（Phase 3 · 4A 方案）
; 编译：iscc installer\yuanxiaoyuan.iss
; 可选覆盖版本：iscc /DMyAppVersion=1.2.0 installer\yuanxiaoyuan.iss
; 产物：dist\yuanxiaoyuan-setup-<version>.exe
;
; 4A 约定（必须与 src/core/paths.mjs 对齐）：
;   AppName        = 元小元活动助手
;   DefaultDirName = {localappdata}\YuanXiaoYuan
;   数据目录       = {localappdata}\YuanXiaoYuan\data（安装/升级/卸载均不得删除）
; 安全：只安装 dist/portable 白名单产物，绝不打包任何账号、token、webhook、日志或 Chrome profile
; ============================================================

#ifndef MyAppVersion
  #define MyAppVersion "1.0.0"
#endif

#define MyAppName "元小元活动助手"
#define MyAppPublisher "天津大学软件学院 · 智慧元小元"
#define MyAppExeName "yxy-launcher.bat"

[Setup]
AppId={{8F3C1D2A-6B4E-4A7D-9C21-5E8B7A0D3F14}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={localappdata}\YuanXiaoYuan
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=yuanxiaoyuan-setup-{#MyAppVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayName={#MyAppName}
VersionInfoVersion={#MyAppVersion}

[Languages]
; 默认英文语言文件保证任何 Inno Setup 6 安装都能编译；
; 安装界面文案在 [Messages] / [Tasks] 中统一改为中文。
; 如已安装非官方简体中文语言包，可改用：
;   Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务:"; Flags: checkedonce

[Files]
Source: "..\dist\portable\*"; DestDir: "{app}"; Excludes: ".portable"; Flags: ignoreversion recursesubdirs createallsubdirs
; data 子目录由程序自行创建并长期保留，安装器不复制、不删除；安装完成后由 [Code] 写入 .installed 标记

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"
Name: "{group}\卸载 {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "立即启动 {#MyAppName}"; Flags: nowait postinstall skipifsilent

[InstallDelete]
; 升级时先清理旧程序文件，避免旧模块残留；{app}\data 与用户按需安装的独立 OCR 目录均保留
Type: filesandordirs; Name: "{app}\src"
Type: filesandordirs; Name: "{app}\public"
Type: filesandordirs; Name: "{app}\tools"
Type: filesandordirs; Name: "{app}\assets"
Type: filesandordirs; Name: "{app}\icons"
Type: filesandordirs; Name: "{app}\runtime"
Type: filesandordirs; Name: "{app}\node_modules"
Type: files; Name: "{app}\launcher-run.log"

[UninstallDelete]
; 卸载只清理程序目录，user data 仍在 {app}\data（Inno 只删自己安装的文件与空目录）
Type: filesandordirs; Name: "{app}\src"
Type: filesandordirs; Name: "{app}\public"
Type: filesandordirs; Name: "{app}\tools"
Type: filesandordirs; Name: "{app}\assets"
Type: filesandordirs; Name: "{app}\icons"
Type: filesandordirs; Name: "{app}\runtime"
Type: filesandordirs; Name: "{app}\node_modules"
Type: filesandordirs; Name: "{app}\ocr-sidecar"
Type: files; Name: "{app}\launcher-run.log"
Type: files; Name: "{app}\.installed"

[Messages]
SetupAppTitle=安装 - %1
SetupWindowTitle=安装 - %1
WelcomeLabel1=欢迎安装 [name]
WelcomeLabel2=安装程序将把 [name] %1 安装到您的电脑。%n%n建议先关闭正在运行的元小元控制台窗口。
WizardSelectDir=选择安装位置
SelectDirDesc=将 [name] 安装到哪个文件夹？
SelectDirLabel3=安装程序将把 [name] 安装到下列文件夹。
SelectDirBrowseLabel=点击“下一步”继续；如需更换位置，点击“浏览”。
WizardSelectTasks=选择附加任务
SelectTasksDesc=选择安装程序需要执行的附加任务。
WizardReady=准备安装
ReadyLabel1=安装程序已准备好，即将开始安装 [name]。
ReadyLabel2a=点击“安装”开始安装，或点击“上一步”检查或更改设置。
WizardInstalling=正在安装
InstallingLabel=正在安装 [name]，请稍候……
FinishedHeadingLabel=[name] 安装完成
FinishedLabelNoIcons=安装程序已完成 [name] 的安装。
FinishedLabel=安装程序已完成 [name] 的安装，点击“完成”退出。
ClickFinish=点击“完成”退出安装程序。

[Code]
function IsYuanRunning(): Boolean;
var
  ResultCode: Integer;
begin
  Result := False;
  if Exec(ExpandConstant('{cmd}'), '/C netstat -ano | findstr ":8899" | findstr "LISTENING"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0) then
  begin
    Result := True;
    Exit;
  end;
  if Exec(ExpandConstant('{cmd}'), '/C tasklist /FI "WINDOWTITLE eq YXY Watchdog*" /NH | findstr /i "node.exe"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0) then
    Result := True;
end;

procedure StopYuanProcesses(AppDir: String);
var
  LocalDataDir: String;
  CmdParams: String;
  ResultCode: Integer;
begin
  LocalDataDir := ExpandConstant('{localappdata}\YuanXiaoYuan\data');
  DeleteFile(AppDir + '\.yxy-running');
  DeleteFile(AppDir + '\data\.yxy-running');
  DeleteFile(LocalDataDir + '\.yxy-running');
  DeleteFile(AppDir + '\.yxy-watchdog');
  DeleteFile(AppDir + '\data\.yxy-watchdog');
  DeleteFile(LocalDataDir + '\.yxy-watchdog');

  CmdParams := '/C taskkill /F /FI "WINDOWTITLE eq YXY Watchdog*" >nul 2>nul & ' +
    'for /f "tokens=5" %p in (''netstat -ano ^| findstr ":8899" ^| findstr "LISTENING"'') do taskkill /F /PID %p >nul 2>nul & ' +
    'for /f "tokens=5" %p in (''netstat -ano ^| findstr ":8898" ^| findstr "LISTENING"'') do taskkill /F /PID %p >nul 2>nul';
  Exec(ExpandConstant('{cmd}'), CmdParams, '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Sleep(1200);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if not IsYuanRunning() then
    Exit;

  if not WizardSilent() then
  begin
    if MsgBox('检测到「元小元活动助手」正在运行（端口 8899 或看门狗进程占用）。' + #13#10 +
              '是否由安装程序先自动温和关闭旧进程后再继续安装/升级？',
              mbConfirmation, MB_YESNO) = IDNO then
    begin
      Result := '请先手动关闭正在运行的「元小元活动助手」控制台窗口，再重新运行安装程序。';
      Exit;
    end;
  end;

  StopYuanProcesses(ExpandConstant('{app}'));
  if IsYuanRunning() then
    Result := '未能自动关闭运行中的元小元进程（端口 8899 仍被占用），请手动关闭控制台窗口后重试。';
end;

function InitializeUninstall(): Boolean;
begin
  Result := True;
  if not IsYuanRunning() then
    Exit;

  if not UninstallSilent() then
  begin
    if MsgBox('检测到「元小元活动助手」正在运行。是否先自动关闭后再继续卸载？',
              mbConfirmation, MB_YESNO) = IDNO then
    begin
      Result := False;
      Exit;
    end;
  end;

  StopYuanProcesses(ExpandConstant('{app}'));
  if IsYuanRunning() then
  begin
    if not UninstallSilent() then
      MsgBox('未能自动关闭运行中的元小元进程，请手动关闭控制台窗口后重试卸载。', mbError, MB_OK);
    Result := False;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
    SaveStringToFile(ExpandConstant('{app}\.installed'), 'installed', False);
end;
