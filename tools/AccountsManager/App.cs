using System;using System.Collections.Generic;using System.Diagnostics;using System.Drawing;using System.IO;using System.Linq;using System.Management;
using System.Reflection;using System.Text;using System.Text.RegularExpressions;using System.Threading;using System.Web.Script.Serialization;using System.Windows.Forms;
[assembly: AssemblyTitle("Tele2Drive Accounts Manager")][assembly: AssemblyProduct("Tele2Drive Accounts Manager")][assembly: AssemblyVersion("1.0.0.0")]
class Account{public string Folder,Base,Key,Name,Letter,Dir,Portable;public bool Main;}
class Proc{public int Id,Parent;public string Cmd;}
static class App{
 public const string Title="Tele2Drive Accounts Manager";
 [STAThread]static void Main(string[] args){
  bool first;var show=new EventWaitHandle(false,EventResetMode.AutoReset,"T2DManagerShow");
  using(new Mutex(true,"T2DManagerOne",out first)){
   if(!first){show.Set();return;}
   Application.EnableVisualStyles();
   var f=new Manager();var h=f.Handle;
   new Thread(()=>{while(show.WaitOne())f.BeginInvoke((Action)f.Reveal);}){IsBackground=true}.Start();
   if(!args.Contains("--tray"))f.Reveal();
   Application.Run();
  }}
}
class Manager:Form{
 readonly string data=Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),startup=Environment.GetFolderPath(Environment.SpecialFolder.Startup);
 readonly ListView list=new ListView();readonly CheckBox auto=new CheckBox(),self=new CheckBox();readonly NotifyIcon tray=new NotifyIcon();bool exiting,told;string exe,last;
 public Manager(){
  Text=App.Title;ClientSize=new Size(570,388);StartPosition=FormStartPosition.CenterScreen;FormBorderStyle=FormBorderStyle.FixedSingle;MaximizeBox=false;Font=new Font("Segoe UI",10);
  Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath)??SystemIcons.Application;
  list.SetBounds(12,12,380,250);list.View=View.Details;list.FullRowSelect=true;list.MultiSelect=false;list.HideSelection=false;
  list.Columns.Add("Drive name",210);list.Columns.Add("Letter",60);list.Columns.Add("Status",100);Controls.Add(list);
  auto.Text="Start this account with Windows";auto.SetBounds(12,272,380,26);Controls.Add(auto);
  self.Text="Start this manager with Windows (in tray)";self.SetBounds(12,302,380,26);Controls.Add(self);
  Button("Add account",12,AddMenu);Button("Edit name / letter",50,Edit);Button("Open",88,()=>With(Start));
  Button("Open all",126,()=>{foreach(var a in Accounts())Start(a,true);});Button("Quit",164,()=>With(a=>Stop(a)));
  Button("Refresh",202,()=>{found=null;Reload();});Button("Remove",240,Remove);Controls.Add(new Label{BorderStyle=BorderStyle.Fixed3D,Bounds=new Rectangle(12,334,546,2)});
  var quit=new Button{Text="Quit manager",Bounds=new Rectangle(12,344,546,34)};quit.Click+=(s,e)=>Quit();Controls.Add(quit);
  // A click on empty space clears a ListView selection: put the last one back once the click is done.
  list.SelectedIndexChanged+=(s,e)=>{var a=Selected();if(a==null){if(list.IsHandleCreated)list.BeginInvoke((Action)Keep);return;}last=a.Folder;auto.Enabled=!a.Main&&(a.Portable==null||OnSystemDrive(a.Portable));auto.Checked=!a.Main&&File.Exists(Link(a.Key));};
  auto.Click+=(s,e)=>{var a=Selected();if(a==null){auto.Checked=false;return;}Guard(()=>{if(auto.Checked&&a.Portable!=null)Seed(a);Shortcut(Link(a.Key),auto.Checked,a.Portable??Exe(),DataArg(a)+" --oculto");});};
  var bar=new MenuStrip();var opt=new ToolStripMenuItem("&Options");bar.Items.Add(opt);
  Action<string,Action> item=(text,act)=>opt.DropDownItems.Add(text,null,(s,e)=>Guard(act));
  item("Add portable exe...",Browse);item("Choose installed Tele2Drive app...",()=>{PickApp();});
  opt.DropDownItems.Add(new ToolStripSeparator());item("Open account's data folder",()=>With(a=>Process.Start("explorer.exe","\""+a.Dir+"\"")));item("Quit all accounts",QuitAll);
  opt.DropDownItems.Add(new ToolStripSeparator());item("About",()=>Info(App.Title+" "+Application.ProductVersion+"\n\nRuns several Tele2Drive accounts side by side."));
  foreach(Control x in Controls)x.Top+=28;ClientSize=new Size(570,416);Controls.Add(bar);MainMenuStrip=bar;
  self.Checked=File.Exists(Link("manager"));
  self.Click+=(s,e)=>{Guard(()=>Shortcut(Link("manager"),self.Checked,self.Checked?Permanent():Application.ExecutablePath,"--tray"));self.Checked=File.Exists(Link("manager"));};
  tray.Icon=Icon;tray.Text=App.Title;tray.Visible=true;tray.ContextMenuStrip=new ContextMenuStrip();tray.DoubleClick+=(s,e)=>Reveal();
  tray.ContextMenuStrip.Opening+=(s,e)=>{BuildMenu();e.Cancel=false;};BuildMenu();
 }
 void Button(string text,int y,Action act){var b=new Button();b.Text=text;b.SetBounds(405,y,153,34);b.Click+=(s,e)=>Guard(act);Controls.Add(b);}
 void Guard(Action a){try{a();}catch(Exception ex){Info(ex.Message);}}
 void Info(string t){MessageBox.Show(t,App.Title);}
 bool Yes(string t){return MessageBox.Show(t,App.Title,MessageBoxButtons.YesNo,MessageBoxIcon.Warning)==DialogResult.Yes;}
 public void Reveal(){Show();WindowState=FormWindowState.Normal;Activate();Guard(Reload);}
 protected override void OnFormClosing(FormClosingEventArgs e){
  if(!exiting&&e.CloseReason==CloseReason.UserClosing){e.Cancel=true;Hide();if(!told){tray.ShowBalloonTip(3000,App.Title,"Still running here in the tray.",ToolTipIcon.Info);told=true;}}
  base.OnFormClosing(e);}
 void BuildMenu(){var m=tray.ContextMenuStrip.Items;m.Clear();m.Add("Show manager",null,(s,e)=>Reveal());m.Add(new ToolStripSeparator());
  Guard(()=>{foreach(var x in Accounts()){var a=x;var i=new ToolStripMenuItem(a.Name+" ("+a.Letter+":)");i.DropDownItems.Add("Open",null,(s,e)=>Guard(()=>Start(a)));i.DropDownItems.Add("Quit",null,(s,e)=>Guard(()=>Stop(a)));m.Add(i);}});
  m.Add(new ToolStripSeparator());m.Add("Quit manager",null,(s,e)=>Quit());}
 void Quit(){exiting=true;tray.Visible=false;Application.Exit();}
 static string Config(string dir){return Path.Combine(dir,"config.json");}
 Dictionary<string,object> Read(string dir){var p=Config(dir);if(!File.Exists(p))return new Dictionary<string,object>();
  return new JavaScriptSerializer{MaxJsonLength=int.MaxValue}.Deserialize<Dictionary<string,object>>(File.ReadAllText(p));}
 void Save(string dir,Dictionary<string,object> c){var p=Config(dir);Directory.CreateDirectory(Path.GetDirectoryName(p));
  var t=new JavaScriptSerializer{MaxJsonLength=int.MaxValue}.Serialize(c);var u=new UTF8Encoding(false);File.WriteAllText(p,t,u);File.WriteAllText(p+".bak",t,u);}
 static string Str(Dictionary<string,object> c,string k,string d){object v;return c.TryGetValue(k,out v)&&v!=null&&v.ToString()!=""?v.ToString():d;}
 List<Account> Accounts(){var r=new List<Account>();if(!Directory.Exists(data))return r;
  foreach(var dir in Directory.GetDirectories(data,"*-public")){var folder=Path.GetFileName(dir);var b=folder.Substring(0,folder.Length-7);var own=Path.Combine(dir,"dados");
   if(b.StartsWith("T2D-P-")||!File.Exists(Config(own))&&!b.StartsWith("T2D-"))continue;
   Dictionary<string,object> c;try{c=Read(own);}catch{c=new Dictionary<string,object>();}
   r.Add(new Account{Dir=own,Folder=folder,Base=b,Main=!Regex.IsMatch(b,@"^(T2D-.+|Tele2Drive-\d+)$"),Key=b.StartsWith("T2D-")?b.Substring(4):b,Name=Str(c,"driveName","Tele2Drive"),Letter=Str(c,"letter","T").ToUpper()});}
  foreach(var exePath in Portables()){var own=Path.Combine(Path.GetDirectoryName(exePath),"Tele2Drive-dados");var b="T2D-P-"+Hash(Path.GetDirectoryName(exePath));
   Dictionary<string,object> c;try{c=Read(own);}catch{c=new Dictionary<string,object>();}
   r.Add(new Account{Dir=own,Portable=exePath,Base=b,Folder=b+"-public",Key=b,Name=Str(c,"driveName","Tele2Drive"),Letter=Str(c,"letter","T").ToUpper()});}
  return r.OrderByDescending(a=>a.Main).ThenBy(a=>a.Name).ToList();}
 List<string> found;
 string Saved{get{return Path.Combine(data,"T2D-Portable.txt");}}
 static string Hash(string s){using(var m=System.Security.Cryptography.MD5.Create())return BitConverter.ToString(m.ComputeHash(Encoding.UTF8.GetBytes(s.ToLowerInvariant()))).Replace("-","").Substring(0,10);}
 // Like "which": running portables, remembered ones, then the usual folders and USB sticks.
 List<string> Portables(){if(found!=null)return found;var all=new List<string>();
  try{if(File.Exists(Saved))all.AddRange(File.ReadAllLines(Saved));}catch{}
  try{using(var q=new ManagementObjectSearcher("SELECT ExecutablePath FROM Win32_Process WHERE Name LIKE 'Tele2Drive%Portable%.exe'"))foreach(ManagementObject o in q.Get())all.Add(o["ExecutablePath"] as string);}catch{}
  var roots=new List<string>{Path.GetDirectoryName(Application.ExecutablePath),Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments),Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),"Downloads")};
  try{roots.AddRange(DriveInfo.GetDrives().Where(d=>d.DriveType==DriveType.Removable&&d.IsReady).Select(d=>d.Name));}catch{}
  foreach(var root in roots){var dirs=new List<string>{root};try{dirs.AddRange(Directory.GetDirectories(root));}catch{}
   foreach(var d in dirs)try{all.AddRange(Directory.GetFiles(d,"Tele2Drive*Portable*.exe"));}catch{}}
  foreach(var p in all.ToArray())try{if(File.Exists(p))foreach(var d in Directory.GetDirectories(Path.GetDirectoryName(p),"T2D *"))all.AddRange(Directory.GetFiles(d,"Tele2Drive*Portable*.exe"));}catch{}
  // One account per folder, because the data sits beside the exe.
  return found=all.Where(p=>!string.IsNullOrEmpty(p)&&File.Exists(p)).GroupBy(p=>Path.GetDirectoryName(p),StringComparer.OrdinalIgnoreCase).Select(g=>g.First()).ToList();}
 // The portable choice is offered only when a portable app was found.
 void AddMenu(){found=null;var p=Portables();if(p.Count==0){Add();return;}
  var m=new ContextMenuStrip();m.Items.Add("Installed app account",null,(s,e)=>Guard(Add));m.Items.Add("Portable account",null,(s,e)=>Guard(AddPortable));
  m.Show(this,new Point(405,76));}
 void Browse(){var d=new OpenFileDialog{Title="Choose the portable Tele2Drive",Filter="Program|*.exe"};if(d.ShowDialog()!=DialogResult.OK)return;
  if(Path.GetFileName(d.FileName).IndexOf("Tele2Drive",StringComparison.OrdinalIgnoreCase)<0&&!Yes("This file name does not look like Tele2Drive. Add it anyway?"))return;
  File.AppendAllText(Saved,d.FileName+Environment.NewLine);found=null;Reload();}
 void PickApp(){var d=new OpenFileDialog{Title="Where is Tele2Drive Public.exe?",Filter="Tele2Drive|Tele2Drive Public.exe"};if(d.ShowDialog()!=DialogResult.OK)return;
  exe=d.FileName;File.WriteAllText(Path.Combine(data,"T2D-Manager.txt"),exe);}
 static void Kill(int id){var k=Process.Start(new ProcessStartInfo("taskkill.exe","/PID "+id+" /T /F"){CreateNoWindow=true,UseShellExecute=false});k.WaitForExit(5000);}
 void QuitAll(){if(!Yes("Quit all accounts and their drives?\n\nFinish copying and uploading first. Unfinished transfers can be lost."))return;
  var all=Procs();foreach(var id in Accounts().SelectMany(a=>Pids(a,all)).Distinct())Kill(id);Thread.Sleep(1000);Reload();}
 // A portable keeps one account beside its exe: use an unused one, or copy the app into its own folder.
 void AddPortable(){var all=Portables();if(all.Count==0){Info("No portable Tele2Drive found.");return;}
  var free=all.FirstOrDefault(p=>!File.Exists(Config(Path.Combine(Path.GetDirectoryName(p),"Tele2Drive-dados"))));
  string n="",l="Z";if(!AskDrive("Add portable account",ref n,ref l,""))return;
  var target=free;
  if(target==null){var src=all[0];var home=Path.GetDirectoryName(src);
   while(Path.GetFileName(home).StartsWith("T2D "))home=Path.GetDirectoryName(home);
   var dir=Path.Combine(home,"T2D "+n);if(Directory.Exists(dir))throw new Exception("This folder already exists:\n"+dir);
   Directory.CreateDirectory(dir);target=Path.Combine(dir,Path.GetFileName(src));
   Cursor=Cursors.WaitCursor;try{File.Copy(src,target);}finally{Cursor=Cursors.Default;}}
  Save(Path.Combine(Path.GetDirectoryName(target),"Tele2Drive-dados"),new Dictionary<string,object>{{"driveName",n},{"letter",l}});
  File.AppendAllText(Saved,target+Environment.NewLine);found=null;
  var folder=Path.GetDirectoryName(target);var a=Accounts().First(x=>x.Portable!=null&&Path.GetDirectoryName(x.Portable)==folder);
  Start(a);Reload();Info("Log in inside the new Tele2Drive window.\n\n"+folder);}
 static bool OnSystemDrive(string p){return string.Equals(Path.GetPathRoot(p),Path.GetPathRoot(Environment.GetFolderPath(Environment.SpecialFolder.System)),StringComparison.OrdinalIgnoreCase);}
 // The saved login is encrypted with a key kept in "Local State": give the new profile the same key.
 void Seed(Account a){var from=Path.Combine(data,"tele2drive-public","Local State");var to=Path.Combine(data,a.Folder,"Local State");
  if(!File.Exists(from)||File.Exists(to))return;Directory.CreateDirectory(Path.GetDirectoryName(to));File.Copy(from,to);}
 static List<Proc> Procs(){var r=new List<Proc>();
  using(var q=new ManagementObjectSearcher("SELECT ProcessId,ParentProcessId,CommandLine FROM Win32_Process WHERE Name='Tele2Drive Public.exe'"))
   foreach(ManagementObject o in q.Get())r.Add(new Proc{Id=Convert.ToInt32(o["ProcessId"]),Parent=Convert.ToInt32(o["ParentProcessId"]),Cmd=o["CommandLine"] as string??""});
  return r;}
 // The first account's main process has no folder in its command line, so find it as the parent.
 static List<int> Pids(Account a,List<Proc> all){var re=new Regex(@"\\("+Regex.Escape(a.Folder)+"|"+Regex.Escape(a.Base)+")(\"|\\s|$)",RegexOptions.IgnoreCase);
  var ids=new HashSet<int>(all.Select(p=>p.Id));return all.Where(p=>re.IsMatch(p.Cmd)).Select(p=>ids.Contains(p.Parent)?p.Parent:p.Id).Distinct().ToList();}
 bool Stop(Account a){if(Pids(a,Procs()).Count==0){Reload();return true;}
  if(!Yes("Quit '"+a.Name+"' ("+a.Letter+":) now?\n\nFinish copying and uploading first. Unfinished transfers can be lost."))return false;
  foreach(var id in Pids(a,Procs()))Kill(id);
  for(int i=0;i<20&&Pids(a,Procs()).Count>0;i++)Thread.Sleep(250);
  Reload();if(Pids(a,Procs()).Count>0){Info("Could not quit it. Quit from its tray icon.");return false;}return true;}
 string Exe(){if(exe!=null&&File.Exists(exe))return exe;
  var memo=Path.Combine(data,"T2D-Manager.txt");if(File.Exists(memo)){exe=File.ReadAllText(memo);if(File.Exists(exe))return exe;}
  var roots=new[]{Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Programs"),Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles)};
  exe=roots.Where(Directory.Exists).SelectMany(Directory.GetDirectories).Select(d=>Path.Combine(d,"Tele2Drive Public.exe")).FirstOrDefault(File.Exists);
  if(exe==null){var d=new OpenFileDialog{Title="Where is Tele2Drive Public.exe?",Filter="Tele2Drive|*.exe"};if(d.ShowDialog()!=DialogResult.OK)throw new Exception("Tele2Drive was not found.");exe=d.FileName;File.WriteAllText(memo,exe);}
  return exe;}
 string DataArg(Account a){return "--user-data-dir=\""+Path.Combine(data,a.Base)+"\"";}
 string Link(string key){return Path.Combine(startup,"Tele2Drive - "+key+".lnk");}
 void Start(Account a){Start(a,false);}
 void Start(Account a,bool hidden){if(a.Portable!=null)Seed(a);Process.Start(new ProcessStartInfo(a.Portable??Exe(),(a.Main?"":DataArg(a))+(hidden?" --oculto":"")){UseShellExecute=false});}
 static void Shortcut(string lnk,bool on,string target,string arguments){if(!on){File.Delete(lnk);return;}
  var shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
  var s=shell.GetType().InvokeMember("CreateShortcut",BindingFlags.InvokeMethod,null,shell,new object[]{lnk});
  foreach(var p in new[]{new[]{"TargetPath",target},new[]{"Arguments",arguments}})s.GetType().InvokeMember(p[0],BindingFlags.SetProperty,null,s,new object[]{p[1]});
  s.GetType().InvokeMember("Save",BindingFlags.InvokeMethod,null,s,null);}
 void Keep(){if(list.SelectedItems.Count>0||list.Items.Count==0)return;
  var i=list.Items.Cast<ListViewItem>().FirstOrDefault(x=>((Account)x.Tag).Folder==last)??list.Items[0];i.Selected=true;i.Focused=true;}
 // Windows cannot start a program from a stick that may be unplugged, so keep a copy on the Desktop
 // (DesktopDirectory also resolves a OneDrive-redirected Desktop).
 string Permanent(){var here=Application.ExecutablePath;
  var system=Path.GetPathRoot(Environment.GetFolderPath(Environment.SpecialFolder.System));
  var root=Path.GetPathRoot(here);
  if(string.Equals(root,system,StringComparison.OrdinalIgnoreCase))return here;
  var copy=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),"Tele2DriveAccountsManager.exe");
  File.Copy(here,copy,true);
  Info("A copy was saved to your Desktop. Windows will start that copy, so keep it there:\n\n"+copy);
  return copy;}
 Account Selected(){return list.SelectedItems.Count>0?(Account)list.SelectedItems[0].Tag:null;}
 void With(Action<Account> act){var a=Selected();if(a==null){Info("Select an account first.");return;}act(a);}
 void Reload(){var was=Selected();var all=new List<Proc>();try{all=Procs();}catch{}
  list.Items.Clear();foreach(var a in Accounts()){var i=new ListViewItem(new[]{a.Name+(a.Portable!=null?" (portable)":""),a.Letter+":",Pids(a,all).Count>0?"Open":"Closed"}){Tag=a};list.Items.Add(i);if(was!=null&&was.Folder==a.Folder)i.Selected=true;}
  if(list.SelectedItems.Count==0&&list.Items.Count>0){list.Items[0].Selected=true;list.Items[0].Focused=true;}ActiveControl=list;}
 bool AskDrive(string title,ref string name,ref string letter,string skip){
  var used=new HashSet<string>(Accounts().Where(a=>a.Folder!=skip).Select(a=>a.Letter));foreach(var d in DriveInfo.GetDrives())used.Add(d.Name.Substring(0,1));
  var f=new Form{Text=title,ClientSize=new Size(320,130),StartPosition=FormStartPosition.CenterParent,FormBorderStyle=FormBorderStyle.FixedDialog,Font=Font,Icon=Icon,MaximizeBox=false,MinimizeBox=false};
  var t=new TextBox{Text=name,MaxLength=32,Bounds=new Rectangle(100,12,205,26)};var c=new ComboBox{DropDownStyle=ComboBoxStyle.DropDownList,Bounds=new Rectangle(100,48,70,26)};
  for(char x='D';x<='Z';x++)if(x.ToString()==letter||!used.Contains(x.ToString()))c.Items.Add(x.ToString());
  if(c.Items.Count==0)throw new Exception("No free drive letter.");c.SelectedItem=letter;if(c.SelectedIndex<0)c.SelectedIndex=c.Items.Count-1;
  var ok=new Button{Text="Save",DialogResult=DialogResult.OK,Bounds=new Rectangle(215,86,90,32)};
  f.Controls.AddRange(new Control[]{new Label{Text="Drive name",Bounds=new Rectangle(12,15,85,24)},new Label{Text="Drive letter",Bounds=new Rectangle(12,51,85,24)},t,c,ok});f.AcceptButton=ok;
  if(f.ShowDialog(this)!=DialogResult.OK)return false;
  name=Regex.Replace(t.Text,"[\\\\/:*?\"<>|]","").Trim();letter=(string)c.SelectedItem;if(name==""){Info("Enter a drive name.");return false;}return true;}
 void Add(){string n="",l="Z";Exe();if(!AskDrive("Add account",ref n,ref l,""))return;
  var b="T2D-"+DateTime.Now.ToString("yyyyMMddHHmmss");Save(Path.Combine(data,b+"-public","dados"),new Dictionary<string,object>{{"driveName",n},{"letter",l}});
  Start(new Account{Base=b});Reload();Info("Log in inside the new Tele2Drive window.");}
 void Edit(){With(a=>{if(!Stop(a))return;var n=a.Name;var l=a.Letter;if(!AskDrive("Edit drive",ref n,ref l,a.Folder))return;
  var c=Read(a.Dir);c["driveName"]=n;c["letter"]=l;Save(a.Dir,c);Reload();});}
 void Remove(){With(a=>{if(a.Main){Info("This is your first account. Sign out inside Tele2Drive instead.");return;}
  if(a.Portable!=null){if(!Stop(a))return;if(File.Exists(Saved))File.WriteAllLines(Saved,File.ReadAllLines(Saved).Where(x=>x!=a.Portable).ToArray());File.Delete(Link(a.Key));Info("Removed from startup and the saved list. Its files were not deleted, so it shows again if it is in a searched folder.");found=null;Reload();return;}
  if(!Stop(a)||!Yes("Delete the saved login and settings of '"+a.Name+"' from this PC?"))return;
  Directory.Delete(Path.Combine(data,a.Folder),true);File.Delete(Link(a.Key));Reload();});}
}
