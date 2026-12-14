import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, FormEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowDownRight, ArrowLeft, ArrowRight, ChevronRight, Cloud, Eye, EyeOff, Folder, Grid2X2, Image,
  Images, LayoutList, LoaderCircle, LockKeyhole, LogOut, Maximize2, Play, Plus, Search, X,
} from 'lucide-react';
import { AnnotationCount } from './annotations';
import samplePhoto from './assets/wedding-garden.jpg';
import brandMark from './assets/vowdiff-mark.png';
import { CloudDrive } from './drive';
import { GalleryGrid } from './gallery-grid';
import { clearMediaCache, Thumbnail } from './media';
import { annotationCount, api, compareNames, errorText, json, roleName, shortDate, stageName, stages } from './model';
import type { Album, AlbumSummary, Comment, Photo, Session, Stage } from './model';
import { Review } from './review';
import { ThemeProvider, ThemeToggle } from './theme';
import './styles.css';

type Location = { drive?: true; folder?: string; album?: string; stage?: Stage; photo?: string };
const sessionKey = 'vowdiff.session';
const sessionStores = ['localStorage', 'sessionStorage'] as const;

function parseLocation(): Location {
  const [album, stage, photo] = window.location.hash.split('?', 1)[0].replace(/^#\/?/, '').split('/');
  if (album === 'drive') return { drive: true, folder: /^[0-9a-f-]{36}$/.test(stage ?? '') ? stage : undefined };
  if (!/^[0-9a-f-]{36}$/.test(album)) return {};
  return { album, stage: stages.find(item => item === stage), photo: /^[0-9a-f-]{36}$/.test(photo ?? '') ? photo : undefined };
}

function takeLinkPassword() {
  const hash = window.location.hash;
  const delimiter = hash.indexOf('?');
  if (delimiter === -1) return undefined;
  const query = new URLSearchParams(hash.slice(delimiter + 1));
  const password = query.get('pwd');
  if (password === null) return undefined;
  query.delete('pwd');
  const remainder = query.toString();
  history.replaceState(history.state, '', (hash.slice(0, delimiter) || '#/') + (remainder ? '?' + remainder : ''));
  return password;
}

function photosForStage(album: Album | undefined, stage: Stage) {
  return (album?.photos ?? []).filter(photo => photo.versions[stage]?.length)
    .sort((a, b) => compareNames(a.key, b.key) || compareNames(a.label, b.label));
}

function savedSession(): Pick<Session, 'token' | 'role'> | null {
  for (const name of sessionStores) {
    try {
      const value = JSON.parse(window[name].getItem(sessionKey) ?? 'null');
      if (typeof value?.token === 'string' && (value.role === 'client' || value.role === 'retoucher')) return value;
    } catch {}
  }
  return null;
}

function Brand({ home }: { home?: () => void }) {
  const icon = <img className="brand-icon" src={brandMark} alt="" />;
  const name = <span>VowDiff</span>;
  return home
    ? <button className="brand" onClick={home} aria-label="VowDiff 相册首页">{icon}{name}</button>
    : <div className="brand">{icon}{name}</div>;
}

function Login({ initialError, onLogin }: { initialError: string; onLogin: (session: Session) => void }) {
  const [password, setPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [error, setError] = useState(initialError);
  const [loading, setLoading] = useState(false);

  async function login(event: FormEvent) {
    event.preventDefault();
    if (!password || loading) return;
    setLoading(true);
    setError('');
    try {
      onLogin(await api<Session>('/session', undefined, json({ password })));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="login-layout">
      <div className="login-visual">
        <img src={samplePhoto} alt="" />
      </div>
      <section className="login-panel">
        <Brand />
        <ThemeToggle className="icon-button login-theme-toggle" />
        <form className="login-form" onSubmit={login}>
          <span className="login-lock"><LockKeyhole size={23} strokeWidth={1.7} /></span>
          <h1>婚纱照审阅</h1>
          <p>输入访问密码，打开你的私人相册。</p>
          <label htmlFor="passcode">访问密码</label>
          <div className="password-field">
            <input autoFocus id="passcode" autoComplete="current-password" value={password} maxLength={128}
              placeholder="请输入访问密码" type={visible ? 'text' : 'password'} onChange={event => setPassword(event.target.value)} required />
            <button type="button" aria-label={visible ? '隐藏密码' : '显示密码'} onClick={() => setVisible(!visible)}>
              {visible ? <EyeOff size={19} /> : <Eye size={19} />}
            </button>
          </div>
          {error && <div className="form-error" role="alert">{error}</div>}
          <button className="button primary login-submit" disabled={loading}>
            {loading ? <><LoaderCircle className="spinner" size={19} />正在验证</> : <><span>进入相册</span><ArrowRight size={18} /></>}
          </button>
        </form>
        <small className="login-footer"><LockKeyhole size={13} /> 仅限授权访问</small>
      </section>
    </main>
  );
}

function Blank({ icon, title, action }: { icon: ReactNode; title: string; action?: ReactNode }) {
  return <div className="blank-state"><div>{icon}</div><strong>{title}</strong>{action}</div>;
}

function AlbumDialog({ token, cancel, created }: { token: string; cancel: () => void; created: (album: Album) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => dialog.current?.showModal(), []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving || !name.trim()) return;
    setSaving(true);
    try {
      created(await api<Album>('/albums', token, json({ name })));
    } catch (cause) {
      setError(errorText(cause));
      setSaving(false);
    }
  }

  return <dialog ref={dialog} className="create-dialog" aria-labelledby="create-title" onCancel={event => { event.preventDefault(); if (!saving) cancel(); }}>
    <form onSubmit={submit}>
      <div className="dialog-title"><span><Folder size={22} /></span><button type="button" onClick={cancel} disabled={saving} aria-label="关闭"><X size={20} /></button></div>
      <h2 id="create-title">新建相册</h2>
      <label htmlFor="album-name">相册名称</label>
      <input autoFocus id="album-name" value={name} onChange={event => setName(event.target.value)} maxLength={70} placeholder="例如：我们的婚纱照" required />
      {error && <p className="form-error" role="alert">{error}</p>}
      <footer><button type="button" className="button secondary" onClick={cancel} disabled={saving}>取消</button>
        <button className="button primary" disabled={saving || !name.trim()}>{saving ? '正在创建…' : '创建相册'}</button></footer>
    </form>
  </dialog>;
}

function Workspace({ session, openFirstOnLogin, onLogout }: { session: Session; openFirstOnLogin: boolean; onLogout: () => void }) {
  const [location, setLocation] = useState(parseLocation);
  const [catalog, setCatalog] = useState<AlbumSummary[]>();
  const [album, setAlbum] = useState<Album>();
  const [failure, setFailure] = useState('');
  const [reload, setReload] = useState(0);
  const [newAlbum, setNewAlbum] = useState(false);
  const [selected, setSelected] = useState('');
  const [search, setSearch] = useState('');
  const [layout, setLayout] = useState<'grid' | 'list'>('grid');
  const pendingLanding = useRef(openFirstOnLogin);
  const mutation = useRef(0);
  const canEdit = session.role === 'retoucher';
  const currentAlbum = album?.id === location.album ? album : undefined;
  const currentStage = location.stage;

  useEffect(() => {
    const update = () => setLocation(parseLocation());
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);

  useEffect(() => {
    setSelected('');
    setSearch('');
  }, [location.album, location.stage]);

  useEffect(() => {
    if (location.drive) {
      pendingLanding.current = false;
      return;
    }
    const abort = new AbortController();
    let initial = true;
    let inProgress = false;
    const refresh = async () => {
      if (inProgress || (document.hidden && !initial)) return;
      inProgress = true;
      const revision = mutation.current;
      try {
        if (location.album) {
          const next = await api<Album>('/albums/' + location.album, session.token, { signal: abort.signal });
          if (!abort.signal.aborted && revision === mutation.current) { setAlbum(next); setFailure(''); }
        } else {
          const next = await api<AlbumSummary[]>('/albums', session.token, { signal: abort.signal });
          if (abort.signal.aborted || revision !== mutation.current) return;
          if (pendingLanding.current) {
            pendingLanding.current = false;
            const first = next[0];
            if (first) {
              const target = await api<Album>('/albums/' + first.id, session.token, { signal: abort.signal }).catch(() => undefined);
              const current = parseLocation();
              if (abort.signal.aborted || revision !== mutation.current || current.album || current.drive) return;
              const photo = photosForStage(target, 'final')[0];
              if (target && photo) {
                setAlbum(target);
                go({ album: target.id, stage: 'final', photo: photo.id }, true);
              }
            }
          }
          setCatalog(next);
          setFailure('');
        }
      } catch (cause) {
        if (initial && !abort.signal.aborted) setFailure(errorText(cause));
      } finally {
        initial = false;
        inProgress = false;
      }
    };
    setFailure('');
    void refresh();
    const interval = window.setInterval(refresh, 16000);
    window.addEventListener('focus', refresh);
    return () => {
      abort.abort();
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
    };
  }, [location.album, location.drive, reload, session.token]);

  function go(next: Location, replace = false) {
    const hash = next.drive ? '#/drive' + (next.folder ? '/' + next.folder : '') :
      '#/' + [next.album, next.stage, next.photo].filter(Boolean).join('/');
    if (replace) history.replaceState(null, '', hash);
    else if (window.location.hash !== hash) window.location.hash = hash;
    setLocation(next);
  }

  function updateComment(photoId: string, versionId: string, commentId: string, comment?: Comment) {
    mutation.current++;
    setAlbum(previous => {
      if (!previous) return previous;
      return {
        ...previous,
        photos: previous.photos.map(photo => {
          if (photo.id !== photoId) return photo;
          const versions = { ...photo.versions };
          for (const stage of stages) {
            versions[stage] = versions[stage]?.map(version => {
              if (version.id !== versionId) return version;
              const index = version.comments.findIndex(item => item.id === commentId);
              if (index === -1 && !comment) return version;
              const comments = [...version.comments];
              if (!comment) comments.splice(index, 1);
              else if (index === -1) comments.push(comment);
              else comments[index] = comment;
              return { ...version, comments };
            });
          }
          return { ...photo, versions };
        }),
      };
    });
  }

  const folderPhotos = currentStage ? photosForStage(currentAlbum, currentStage) : [];
  const query = search.trim().toLowerCase();
  const visiblePhotos = query ? folderPhotos.filter(photo => photo.label.toLowerCase().includes(query) ||
    photo.key.includes(query) || photo.versions[currentStage!]?.[0].file.toLowerCase().includes(query)) : folderPhotos;
  const reviewPhoto = location.photo ? folderPhotos.find(photo => photo.id === location.photo) : undefined;
  const reviewPhotos = reviewPhoto && !visiblePhotos.includes(reviewPhoto) ? folderPhotos : visiblePhotos;
  const openReview = (photo: Photo) => go({ ...location, photo: photo.id });
  const review = currentAlbum && currentStage && reviewPhoto &&
    <Review key={currentAlbum.id + '/' + currentStage} album={currentAlbum} scope={currentStage} photos={reviewPhotos} photo={reviewPhoto} session={session}
      onSelect={photo => go({ ...location, photo }, true)} onClose={() => go({ album: location.album, stage: currentStage }, true)}
      onDrive={() => go({ drive: true })}
      onComment={(photoId, versionId, comment) => updateComment(photoId, versionId, comment.id, comment)}
      onRemoveComment={updateComment} />;

  function renderPhoto(photo: Photo, style?: CSSProperties) {
    const version = photo.versions[currentStage!]![0];
    const comments = annotationCount(version);
    const versionCount = photo.versions[currentStage!]!.length;
    return <button key={photo.id} className="photo-card" style={style} aria-pressed={selected === photo.id}
      onClick={event => {
        if (event.target instanceof Element && event.target.closest('.photo-expand')) openReview(photo);
        else setSelected(photo.id);
      }} onDoubleClick={() => openReview(photo)} onKeyDown={event => {
        if (event.key === 'Enter') { event.preventDefault(); openReview(photo); }
      }}>
      <span className="photo-preview">
        <Thumbnail album={currentAlbum!.id} version={version} token={session.token} lazy />
        <span className="photo-expand" aria-hidden="true"><Maximize2 size={16} /></span>
      </span>
      <span className="photo-meta">
        <span className="photo-filename-line">
          {layout === 'grid' && <AnnotationCount count={comments} />}
          <span className="photo-filename">{version.file}</span>
          {layout === 'grid' && versionCount > 1 && <small className="photo-version-label">V{version.number}</small>}
        </span>
        {layout === 'list' && (versionCount > 1 || comments > 0) && <small>{[
          versionCount > 1 ? 'V' + version.number : '', comments ? comments + ' 条批注' : '',
        ].filter(Boolean).join(' · ')}</small>}
      </span>
      {layout === 'list' && <span className="list-date">{shortDate(version.createdAt)}</span>}
    </button>;
  }

  return <>
    {!review && <header className="masthead">
      <Brand home={() => go({})} />
      <div className="account">
        <nav className="workspace-nav" aria-label="工作区">
          <a href="#/" aria-current={!location.drive ? 'page' : undefined}><Images size={17} /><span>相册</span></a>
          <a href="#/drive" aria-current={location.drive ? 'page' : undefined}><Cloud size={18} /><span>云盘</span></a>
        </nav>
        <span className={'role-chip ' + session.role}><i />{roleName[session.role]}</span>
        <ThemeToggle />
        <button className="icon-button" aria-label="退出登录" title="退出登录" onClick={onLogout}><LogOut size={19} /></button>
      </div>
    </header>}
    <CloudDrive active={Boolean(location.drive)} folderId={location.folder ?? null} session={session}
      navigate={folder => go({ drive: true, folder: folder ?? undefined })} />
    {review}
    {!review && !location.drive && <><main className="workspace">
      <nav className="breadcrumbs" aria-label="当前位置">
        <button onClick={() => go({})} disabled={!location.album}><Images size={16} />相册</button>
        {location.album && <><ChevronRight size={14} /><button disabled={!currentStage} onClick={() => go({ album: location.album })}>{currentAlbum?.name ?? '相册'}</button></>}
        {currentStage && <><ChevronRight size={14} /><span aria-current="page">{stageName[currentStage]}</span></>}
      </nav>

      {!location.album && <>
        <div className="page-heading"><div><h1>我的相册</h1><p>{catalog ? catalog.length + ' 个相册' : '婚纱照审阅空间'}</p></div>
          {canEdit && <button className="button primary" onClick={() => setNewAlbum(true)}><Plus size={18} />新建相册</button>}
        </div>
        {failure ? <Blank icon={<Image size={26} />} title={failure} action={<button className="button secondary" onClick={() => setReload(reload + 1)}>重试</button>} />
          : !catalog ? <Blank icon={<LoaderCircle className="spinner" size={25} />} title="正在加载相册" />
          : !catalog.length ? <Blank icon={<Folder size={29} />} title="还没有相册"
            action={canEdit && <button className="button secondary" onClick={() => setNewAlbum(true)}>创建第一个相册</button>} />
          : <div className="album-grid">
            {catalog.map(item => <button className="album-card" key={item.id} onClick={() => go({ album: item.id })}>
              <span className="album-cover">
                {item.cover ? <Thumbnail album={item.id} version={item.cover} token={session.token} lazy /> : <Images size={38} strokeWidth={1.2} />}
                <span className="album-count"><Images size={14} />{item.count} 组照片</span>
              </span>
              <span className="album-card-caption"><span><strong>{item.name}</strong><small>{shortDate(item.createdAt)}</small></span><ArrowDownRight size={20} /></span>
            </button>)}
          </div>}
      </>}

      {location.album && !currentAlbum && (failure
        ? <Blank icon={<Image size={26} />} title={failure} action={<button className="button secondary" onClick={() => go({})}>返回相册</button>} />
        : <Blank icon={<LoaderCircle className="spinner" size={25} />} title="正在加载相册" />)}

      {currentAlbum && !currentStage && <>
        <div className="page-heading"><div><h1>{currentAlbum.name}</h1><p>{currentAlbum.photos.length} 组照片</p></div></div>
        <div className="folder-grid">
          {stages.map(stage => {
            const files = currentAlbum.photos.filter(photo => photo.versions[stage]?.length);
            return <button className={'folder-card tone-' + stage} key={stage} onClick={() => go({ album: currentAlbum.id, stage })}>
              <span className="folder-icon"><Folder size={32} strokeWidth={1.55} /></span>
              <span className="folder-meta"><strong>{stageName[stage]}</strong><small>{files.length} 张照片</small></span>
              <ChevronRight className="folder-arrow" size={20} />
            </button>;
          })}
        </div>
      </>}

      {currentAlbum && currentStage && <>
        <div className="page-heading">
          <div><h1>{stageName[currentStage]}</h1><p>{folderPhotos.length} 张照片</p></div>
          <div className="page-actions">
            <button className="button secondary" disabled={!visiblePhotos.length} onClick={() => {
              const photo = visiblePhotos.find(item => item.id === selected) ?? visiblePhotos[0];
              if (photo) openReview(photo);
            }}><Play size={16} />幻灯片</button>
          </div>
        </div>
        {folderPhotos.length > 0 ? <>
          <div className="library-toolbar">
            <label className="search"><Search size={17} /><input aria-label="搜索照片" placeholder="搜索照片编号" value={search} onChange={event => setSearch(event.target.value)} /></label>
            <div className="view-toggle">
              <button className="icon-button" aria-label="网格视图" title="网格视图" aria-pressed={layout === 'grid'} onClick={() => setLayout('grid')}><Grid2X2 size={17} /></button>
              <button className="icon-button" aria-label="列表视图" title="列表视图" aria-pressed={layout === 'list'} onClick={() => setLayout('list')}><LayoutList size={17} /></button>
            </div>
          </div>
          {!visiblePhotos.length ? <Blank icon={<Search size={27} />} title="没有匹配的照片" />
            : layout === 'grid' ? <GalleryGrid photos={visiblePhotos} stage={currentStage} renderPhoto={renderPhoto} />
            : <div className="photo-library list">{visiblePhotos.map(photo => renderPhoto(photo))}</div>}
        </> : <Blank icon={<Image size={27} />} title={'暂无' + stageName[currentStage]} />}
        {location.photo && !reviewPhoto && <button className="button secondary" onClick={() => go({ album: location.album, stage: currentStage }, true)}><ArrowLeft size={16} />返回照片列表</button>}
      </>}
    </main>
    {newAlbum && <AlbumDialog token={session.token} cancel={() => setNewAlbum(false)} created={result => {
      setNewAlbum(false); setAlbum(result); go({ album: result.id });
    }} />}</>}
  </>;
}

function App() {
  const [cached] = useState(savedSession);
  const [checking, setChecking] = useState(true);
  const [loginError, setLoginError] = useState('');
  const [session, setSession] = useState<Session | null>(null);
  const [openFirstOnLogin, setOpenFirstOnLogin] = useState(false);
  const activeToken = useRef<string>(cached?.token);
  function setActive(next: Session | null) {
    for (const name of sessionStores) {
      try {
        if (next) window[name].setItem(sessionKey, JSON.stringify(next));
        else window[name].removeItem(sessionKey);
      } catch {}
    }
    if (activeToken.current !== next?.token) clearMediaCache();
    activeToken.current = next?.token;
    setSession(next);
  }

  function enter(next: Session) {
    const location = parseLocation();
    setOpenFirstOnLogin(!location.album && !location.drive);
    setActive(next);
  }

  useEffect(() => {
    let attempt = 0;
    async function authenticate(password?: string) {
      const current = ++attempt;
      if (password === undefined && !cached) { setChecking(false); return; }
      setChecking(true);
      setLoginError('');
      try {
        let next: Session;
        if (password !== undefined) {
          if (!password || password.length > 128) throw new Error('链接中的访问密码无效。');
          next = await api<Session>('/session', undefined, json({ password }));
        } else {
          const token = cached!.token;
          next = { ...await api<Pick<Session, 'id' | 'role'>>('/session', token), token };
        }
        if (current === attempt) enter(next);
      } catch (cause) {
        if (current === attempt) {
          setSession(null);
          setLoginError(errorText(cause));
        }
      } finally {
        if (current === attempt) setChecking(false);
      }
    }
    const end = (event: Event) => {
      if ((event as CustomEvent).detail === activeToken.current) setActive(null);
    };
    const followLink = () => {
      const password = takeLinkPassword();
      if (password !== undefined) void authenticate(password);
    };
    window.addEventListener('vowdiff:expired', end);
    window.addEventListener('hashchange', followLink);
    void authenticate(takeLinkPassword());
    return () => {
      attempt++;
      window.removeEventListener('vowdiff:expired', end);
      window.removeEventListener('hashchange', followLink);
    };
  }, [cached]);

  if (checking) return <div className="app-loading"><LoaderCircle className="spinner" size={29} /><span>正在验证访问权限</span></div>;
  if (!session) return <Login initialError={loginError} onLogin={enter} />;
  return <Workspace key={session.token} session={session} openFirstOnLogin={openFirstOnLogin} onLogout={() => {
    const oldToken = session.token;
    setActive(null);
    void api('/session', oldToken, { method: 'DELETE' }).catch(() => {});
  }} />;
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing gallery root');
createRoot(root).render(<ThemeProvider><App /></ThemeProvider>);
